#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { loadConfig, getTarget, DIRS } from './lib/config.js';
import { normalizeUrl, pageId, buildUrlFilter, resolveUrlPatterns } from './lib/urls.js';
import { loadState, saveState, addPage, pickBatch, weeklyCapFor, canonicalizeState, cooldownUntil } from './lib/state.js';
import { resolveCanonicalOrigin } from './lib/canonical.js';
import { detectBlock } from './lib/access.js';
import { cookieNames } from './lib/probe.js';
import { isoWeek, addWeeks } from './lib/week.js';
import { fetchRobots } from './lib/robots.js';
import { discoverFromSitemaps } from './lib/sitemap.js';
import { checkLinks } from './lib/links.js';
import { ratesFor, shouldRun, normalizeRate } from './lib/sampling.js';
import { selectStablePerformanceCohort } from './lib/performance-cohort.js';
import { shouldStopForBlocks, blockBackoffMs, BLOCK_COOLDOWN_WEEKS } from './lib/block-policy.js';
import { loadPriorityUrls } from './lib/top-tasks.js';
import { pageFingerprint } from './lib/page-records.js';
import { syncObservationsFromState } from './lib/observations.js';
import { runAxe } from './engines/axe.js';
import { attachElementEvidence } from './lib/element-evidence.js';
import { capturePageScreenshot } from './lib/screenshots.js';
import { runComponentObservation, annotateComponentExamples } from './engines/component-observation.js';
import { runConsentAction } from './engines/consent-action.js';
import { runAlfa } from './engines/alfa.js';
import { runPlainLanguage } from './engines/plain-language.js';
import { runDeprecatedHtml } from './engines/deprecated-html.js';
import { runResources } from './engines/resources.js';
import { runImages, createImageCollector } from './engines/images.js';
import { runStandards } from './engines/standards.js';
import { runSecurity } from './engines/security.js';
import { runPublicInterest } from './engines/public-interest.js';
import { runOfflineResilience } from './engines/offline-resilience.js';
import { runTech } from './engines/tech.js';
import { createLighthouseRunner } from './engines/lighthouse.js';
import { createSustainabilityCollector } from './engines/sustainability.js';
import { createThirdPartyCollector } from './engines/third-party.js';
import { createPerformanceResourceCollector } from './engines/performance-resources.js';

/**
 * One scan run for one domain. Designed to be boring:
 *
 *  1. Load state (the only mutable file).
 *  2. Seed from sitemap + homepage if state is empty.
 *  3. Pick a batch of pages not yet scanned this ISO week.
 *  4. Scan each page; write one JSON record per page under
 *     data/<domain>/<week>/pages/. Discover same-host links into state.
 *  5. Append a run log; save state. Done.
 *
 * Reports never read state. They read data/. There is exactly one
 * source of truth for every view.
 *
 * Usage: node src/scan.js --domain example.gov [--budget 50] [--base-url http://localhost:8080]
 *   --base-url is for tests: scan a local server while keeping the
 *   domain identity from config.
 */

const args = parseArgs(process.argv.slice(2));
if (!args.domain) {
  console.error('Usage: node src/scan.js --domain <domain> [--budget N] [--base-url URL]');
  process.exit(1);
}

const config = loadConfig();
const target = getTarget(config, args.domain);
const week = isoWeek();
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
const budget = args.budget ? parseInt(args.budget, 10) : target.pages_per_run;
// If VITAL_SCAN_TIME_BUDGET_MINUTES is set, stop scanning new pages after
// that many minutes so the script can exit cleanly (link-check, state save,
// browser close) before the CI job's hard timeout fires.
const scanDeadlineMs = process.env.VITAL_SCAN_TIME_BUDGET_MINUTES
  ? Date.now() + parseInt(process.env.VITAL_SCAN_TIME_BUDGET_MINUTES, 10) * 60_000
  : null;
const baseOrigin = args['base-url'] ?? `https://${target.domain}`;
const host = new URL(baseOrigin).hostname;
const settleDelay = parseInt(process.env.VITAL_A11Y_SETTLE_DELAY_MS ?? target.settle_delay_ms, 10);
// Network-idle is a passive wait (Playwright listens; nothing is requested),
// so this cap only bounds runner idle time — it cannot add load to the target.
// Sites with persistent analytics beacons never reach networkidle; without an
// independent cap they'd burn the full nav_timeout_ms (30s) per page.
const networkIdleCap = Math.min(
  parseInt(target.networkidle_cap_ms ?? 8000, 10),
  target.nav_timeout_ms
);

const log = (...m) => console.log(`[${target.key}]`, ...m);
log(`run ${runId} week ${week} budget ${budget}`);
const mib = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
const logMemory = (phase) => {
  const { rss, heapUsed, heapTotal, external } = process.memoryUsage();
  log(
    `mem ${phase} rss:${mib(rss)}MiB heap:${mib(heapUsed)}/${mib(heapTotal)}MiB external:${mib(external)}MiB`
  );
};
logMemory('start');

const state = loadState(target.key, target.domain);
// Scheduled runs skip these domains in list-scan-domains.js; this covers
// single-domain dispatches and local runs.
const cooldownWeek = cooldownUntil(state, week);
if (cooldownWeek) {
  log(`blocked cooldown: next probe ${cooldownWeek}; no requests this run`);
  process.exit(0);
}
const probeOnly = Boolean(state.blockedCooldown?.nextProbeWeek);

// --- Canonical origin -------------------------------------------------
// The scheme and host the homepage redirects to. Every same-site URL is
// recorded in that form, so a page linked as http:// and https://, or on
// the apex and www., is one page scanned once rather than two scans behind
// a redirect each. A site with no working HTTPS is scanned over http and
// fails the "Served over HTTPS" check.
const canonical = await resolveCanonicalOrigin(baseOrigin, target.user_agent, target.nav_timeout_ms);
const siteOrigin = canonical.origin;
log(`canonical origin ${siteOrigin}${canonical.note ? ` (${canonical.note})` : ''}`);
if (canonical.httpsProblem) log(`HTTPS: ${canonical.httpsProblem}`);
const canonicalized = canonicalizeState(state, siteOrigin);
if (canonicalized.moved || canonicalized.merged) {
  log(`state: ${canonicalized.moved} URL(s) moved to ${siteOrigin}, ${canonicalized.merged} duplicate(s) merged`);
  saveState(target.key, state);
}

// --- Seed -------------------------------------------------------------
if (Object.keys(state.pages).length === 0) {
  log('state empty; seeding from sitemap and homepage');
  const seeds = await discoverFromSitemaps(siteOrigin, host, target.user_agent, 20000, target.urlIgnoreParams ?? []);
  log(`sitemap yielded ${seeds.length} URLs`);
  const homeNorm = normalizeUrl(siteOrigin + '/', siteOrigin, host, siteOrigin, target.urlIgnoreParams ?? []);
  if (homeNorm) addPage(state, pageId(homeNorm), homeNorm, 0);
  for (const u of seeds) addPage(state, pageId(u), u, 1);
  state.seededAt = new Date().toISOString();
  saveState(target.key, state);
}

// --- Priority URLs ----------------------------------------------------
// Top tasks (e.g. from top-task-finder) that must be covered every week.
// Re-applied every run so the list can change and newly-added priority
// URLs are promoted in the frontier. pickBatch scans these first.
const priorityUrls = loadPriorityUrls(target, siteOrigin, undefined, siteOrigin);
if (priorityUrls.length) {
  let promoted = 0;
  for (const u of priorityUrls) if (addPage(state, pageId(u), u, 0, { priority: true })) promoted++;
  log(`priority: ${priorityUrls.length} configured, ${promoted} added/promoted`);
  saveState(target.key, state);
}

// --- Stable performance cohort ---------------------------------------
// Mark a bounded, persistent set of pages before choosing this run's batch.
// This does not add a visit or bypass the weekly cap; it makes the same
// representative pages available for matched-page trends and Lighthouse.
const performanceCohort = selectStablePerformanceCohort(state, target, siteOrigin);
if (performanceCohort.stable.length) {
  saveState(target.key, state);
  log(`performance cohort: ${performanceCohort.stable.length} stable page(s), ${performanceCohort.familiesRepresented.length} family representative(s)`);
}

// --- URL filter -------------------------------------------------------
// url_include / url_exclude patterns (inline arrays and/or *_file lists) from
// targets.yml, matched as substrings or /regex/. Applied when adding URLs to
// the frontier and before scanning each page. Priority URLs bypass the filter
// so must-cover pages are never accidentally excluded.
const urlFilter = buildUrlFilter(target);
const includePatterns = resolveUrlPatterns(target.url_include, target.url_include_file, target.key);
const excludePatterns = resolveUrlPatterns(target.url_exclude, target.url_exclude_file, target.key);
if (includePatterns.length || excludePatterns.length) {
  log(`URL filter: include=${JSON.stringify(includePatterns)}, exclude=${JSON.stringify(excludePatterns)}`);
}

// --- Robots -----------------------------------------------------------
const robots = await fetchRobots(siteOrigin, target.user_agent);
const delayMs = Math.max(
  target.delay_ms,
  robots.crawlDelay ? Math.min(robots.crawlDelay * 1000, 10000) : 0
);

// --- Batch ------------------------------------------------------------
const weeklyCap = weeklyCapFor(target);
let { batch, scannedThisWeek } = pickBatch(state, week, budget, weeklyCap);
if (probeOnly) {
  const home = siteOrigin + '/';
  batch = batch.filter((item) => item.url === home).slice(0, 1);
  log(`blocked cooldown probe: ${batch.length ? home : 'homepage not in frontier'}`);
}
log(`${scannedThisWeek} scanned in ${week}; cap ${weeklyCap} (importance ${target.importance ?? 3}); batch of ${batch.length}`);
if (batch.length === 0) {
  log('nothing to do');
  process.exit(0);
}

// --- Scan -------------------------------------------------------------
const pagesDir = path.join(DIRS.data, target.key, week, 'pages');
const runsDir = path.join(DIRS.data, target.key, week, 'runs');
fs.mkdirSync(pagesDir, { recursive: true });
fs.mkdirSync(runsDir, { recursive: true });

const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
const context = await browser.newContext({
  userAgent: target.user_agent,
  viewport: { width: 1280, height: 800 },
});
context.setDefaultNavigationTimeout(target.nav_timeout_ms);

// Per-engine weekly sampling rates (config single source of truth). An
// engine runs on a page iff shouldRun(engine, pageId, week, rate). Each
// page's per-engine membership is recorded so reports can show coverage.
const rates = ratesFor(config, target);
const enginesRun = {}; // engine -> count of pages it ran on this run
const tally = { ok: 0, blocked: 0, timeout: 0, robots_skipped: 0, url_filtered: 0, non_html: 0, redirect: 0, error: 0 };
let consecutiveBlocks = 0;
// Historical screenshots: opt-in, bounded per run, one per page with findings.
const screenshotConfig = target.screenshots ?? { enabled: false };
const screenshotsEnabled = screenshotConfig.enabled === true;
let screenshotsTaken = 0;

const runLog = { runId, week, domain: target.domain, canonical, robots: { rootAllowed: robots.isAllowed('/') }, startedAt: new Date().toISOString(), scanned: [], errors: [], sampling: rates,
  browser: { userAgent: target.user_agent, viewport: { width: 1280, height: 800 } }, screenshots: { enabled: screenshotsEnabled, captured: 0 } };
// Opt-in: dismiss a configured consent dialog once per run so it is audited once, not on every page.
let consentDone = false;
if (target.consentHandling) runLog.consent = { choice: target.consentHandling.choice, attempts: 0, clicked_on: null };
runLog.performanceCohort = {
  stable: batch.filter((item) => item.stableCohort).map((item) => ({ url: item.url, reason: item.stableCohort.reason })),
  selected_in_batch: batch.filter((item) => item.stableCohort).length,
};

// Link checking: collect links seen on pages that are in link-check's
// sample, then probe them once after the scan. Rate > 0 enables it.
const checkLinksEnabled = normalizeRate(rates['link-check']) > 0;
const linksSeen = new Set();
const linkSources = new Map(); // url -> Set of pages that link to it (capped)

// Lighthouse: slow (own Chrome). Launched once if its rate is > 0 and
// not in test mode (it audits the live URL, not a local fixture).
const lighthouseEnabled = normalizeRate(rates['lighthouse']) > 0;
let lighthouse = null;
if (lighthouseEnabled && !args['base-url']) {
  lighthouse = await createLighthouseRunner({ timeoutMs: target.nav_timeout_ms, log });
}

// Checkpoint state every STATE_SAVE_EVERY pages rather than after every
// page. saveState re-serializes the whole crawl frontier, which grows as
// discovery adds URLs, so per-page saving is O(N^2) over a run on large
// sites. Checkpointing bounds the worst-case loss on an interrupted run
// to this many pages — cheap, since unsaved "scanned" marks just cause a
// little idempotent rescanning next run.
const STATE_SAVE_EVERY = 25;
let sincePersist = 0;
let processedPages = 0;

// Security and public-interest are origin-level checks (headers, TLD,
// security.txt, a11y statement, etc.) — identical for every page in a run,
// so compute each once on first use and reuse it rather than re-fetching
// the same origin-level requests per sampled page.
let securityResult;
let publicInterestResult;
let offlineResilienceResult;

for (const item of batch) {
  if (processedPages > 0 && processedPages % 10 === 0) {
    logMemory(`progress ${processedPages}/${batch.length}`);
  }
  if (scanDeadlineMs && Date.now() >= scanDeadlineMs) {
    log('time budget reached; stopping scan early for clean exit');
    break;
  }
  processedPages++;

  // Scanned earlier in this run, as the landing page of a redirect.
  if (state.pages[item.id].lastScannedWeek === week) continue;

  const urlPath = new URL(item.url).pathname;

  // URL filter: skip pages that don't match url_include / url_exclude, unless
  // explicitly marked as a priority URL (those bypass filtering).
  if (!item.priority && !urlFilter(item.url)) {
    log(`url-filter skip: ${item.url}`);
    state.pages[item.id].lastScannedWeek = week;
    state.pages[item.id].lastStatus = 'url-filtered';
    tally.url_filtered++;
    if (++sincePersist >= STATE_SAVE_EVERY) { saveState(target.key, state); sincePersist = 0; }
    continue;
  }

  if (!robots.isAllowed(urlPath)) {
    log(`robots disallow: ${item.url}`);
    tally.robots_skipped++;
    state.pages[item.id].lastScannedWeek = week; // do not retry this week
    state.pages[item.id].lastStatus = 'robots-disallowed';
    if (++sincePersist >= STATE_SAVE_EVERY) {
      saveState(target.key, state);
      sincePersist = 0;
    }
    continue;
  }

  // In test mode (--base-url), rewrite the target host to the local server.
  const fetchUrl = args['base-url']
    ? item.url.replace(/^https?:\/\/[^/]+/, args['base-url'])
    : item.url;

  // Decide this page's engine sample up front. sustainability must be
  // decided before navigation because its collector listens to responses.
  const runs = (engine) => shouldRun(engine, item.id, week, rates[engine]);
  const mark = (engine) => { enginesRun[engine] = (enginesRun[engine] ?? 0) + 1; };

  // Pre-flight HEAD check: some links have no file extension but serve a
  // PDF/binary (e.g. /files/document/...pdf). Navigating to those makes
  // Chromium start a download and throws. A cheap HEAD lets us detect the
  // content type first and skip navigation for non-HTML, recording it as
  // a non-HTML resource instead of erroring.
  const headType = await headContentType(fetchUrl, target.user_agent, target.nav_timeout_ms);
  if (headType && !headType.includes('html') && !headType.includes('xml')) {
    state.pages[item.id].lastScannedWeek = week;
    state.pages[item.id].lastScannedAt = new Date().toISOString();
    state.pages[item.id].lastStatus = 'non-html';
    fs.writeFileSync(
      path.join(pagesDir, `${item.id}.json`),
      JSON.stringify({ pageId: item.id, url: item.url, week, runId, scannedAt: new Date().toISOString(), status: 200, depth: item.depth, nonHtml: { contentType: headType } })
    );
    tally.non_html++;
    runLog.scanned.push(item.id);
    log(`skip non-HTML (${headType.split(';')[0]}): ${urlPath}`);
    if (++sincePersist >= STATE_SAVE_EVERY) { saveState(target.key, state); sincePersist = 0; }
    await new Promise((r) => setTimeout(r, delayMs));
    continue;
  }

  const page = await context.newPage();
  const sustain = runs('sustainability') ? createSustainabilityCollector(page) : null;
  const imgCollector = runs('images') ? createImageCollector(page) : null;
  // Third-party collector must be attached before navigation so it sees every
  // response (like sustainability). Keyed on the page's canonical URL so
  // same-site subdomains are classified first-party.
  const thirdParty = runs('third-party') ? createThirdPartyCollector(page, item.url) : null;
  const perfResources = runs('performance-resources') ? createPerformanceResourceCollector(page, item.url) : null;

  try {
    const response = await page.goto(fetchUrl, { waitUntil: 'load' });
    const status = response?.status() ?? 0;

    // A page that lands on another page of this site (moved, or a case or
    // trailing-slash redirect) is recorded once, under where it lands. The
    // requested URL stays in the frontier as a redirect: not a page of its
    // own, and not rescanned this week.
    let recId = item.id;
    let recUrl = item.url;
    const landed = normalizeUrl(page.url(), page.url(), host, siteOrigin, target.urlIgnoreParams ?? []);
    if (landed && landed !== item.url) {
      const landedId = pageId(landed);
      addPage(state, landedId, landed, item.depth);
      Object.assign(state.pages[item.id], {
        lastScannedWeek: week,
        lastScannedAt: new Date().toISOString(),
        lastStatus: 'redirect',
        redirectTo: landed,
        failCount: 0,
      });
      tally.redirect++;
      // Not audited now when it was already scanned this week, or when
      // robots.txt or the URL filter would have skipped it; in those cases
      // its own frontier entry is handled in its turn, without a fetch.
      const skip = state.pages[landedId].lastScannedWeek === week ? 'already scanned this week'
        : !robots.isAllowed(new URL(landed).pathname) ? 'robots disallow'
          : !item.priority && !urlFilter(landed) ? 'url-filter' : null;
      if (skip) {
        log(`redirect ${urlPath} → ${landed} (${skip})`);
        if (++sincePersist >= STATE_SAVE_EVERY) { saveState(target.key, state); sincePersist = 0; }
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      log(`redirect ${urlPath} → ${landed}`);
      recId = landedId;
      recUrl = landed;
    }

    // A firewall's challenge or refusal is not the page: record it as
    // blocked, naming the firewall, and run no audit on it.
    const setCookies = ((await response?.headersArray?.()) ?? [])
      .filter((h) => h.name.toLowerCase() === 'set-cookie').map((h) => h.value);
    const block = detectBlock({ status, headers: response?.headers() ?? {}, cookies: cookieNames(setCookies) });
    if (block) {
      const scannedAt = new Date().toISOString();
      fs.writeFileSync(
        path.join(pagesDir, `${recId}.json`),
        JSON.stringify({ pageId: recId, url: recUrl, week, runId, scannedAt, status, depth: item.depth, blocked: block })
      );
      runLog.scanned.push(recId);
      Object.assign(state.pages[recId], { lastScannedWeek: week, lastScannedAt: scannedAt, lastStatus: status, failCount: 0 });
      tally.blocked++;
      consecutiveBlocks++;
      log(`blocked ${status} ${new URL(recUrl).pathname}: firewall ${block.kind}${block.by.length ? ` (${block.by.join(', ')})` : ''}`);
      if (++sincePersist >= STATE_SAVE_EVERY) { saveState(target.key, state); sincePersist = 0; }
      const forceStop = probeOnly;
      const decision = shouldStopForBlocks({ attempted: processedPages, blocked: tally.blocked, consecutive: consecutiveBlocks });
      if (forceStop || decision.stop) {
        const nextProbeWeek = addWeeks(week, BLOCK_COOLDOWN_WEEKS);
        state.blockedCooldown = { sinceWeek: state.blockedCooldown?.sinceWeek ?? week, lastBlockedWeek: week, nextProbeWeek };
        decision.stop = true;
        decision.reason = forceStop ? 'blocked during cooldown probe' : decision.reason;
        runLog.stoppedReason = 'blocked';
        runLog.blockedStop = { reason: decision.reason, attempted: processedPages, blocked: tally.blocked, consecutive: consecutiveBlocks, nextProbeWeek, at: new Date().toISOString() };
        log(`stopping run: ${decision.reason}`);
        saveState(target.key, state);
        break;
      }
      const backoff = blockBackoffMs({ status, retryAfter: (response?.headers() ?? {})['retry-after'], consecutive: consecutiveBlocks });
      await new Promise((r) => setTimeout(r, Math.max(delayMs, backoff)));
      continue;
    }
    // Let late async rendering settle before auditing. Government sites
    // routinely fetch/hydrate after the load event, which produces
    // transient false positives if axe/alfa run too early.
    //
    //   1. Wait for the network to go quiet (best-effort: capped at
    //      networkidle_cap_ms — independent of nav_timeout_ms — so a
    //      site with persistent connections — analytics beacons,
    //      websockets — can't stall the scan).
    //   2. Then always wait the fixed settle delay (default 1s).
    try {
      await page.waitForLoadState('networkidle', { timeout: networkIdleCap });
    } catch {
      // networkidle never reached within the cap; the settle delay below
      // still gives the page time to finish rendering.
    }
    await page.waitForTimeout(settleDelay);

    const record = {
      pageId: recId,
      url: recUrl,
      week,
      runId,
      scannedAt: new Date().toISOString(),
      status,
      depth: item.depth,
    };

    // Measure page weight from the page load itself — BEFORE running the
    // audit engines. The audits (Alfa's DOM serialization, axe injection,
    // any lazy content they trigger) generate their own network traffic;
    // collecting after them would conflate audit activity with the real
    // page weight and couple the number to which engines happened to run.
    if (sustain) { record.sustainability = await sustain.collect(); mark('sustainability'); }
    // Same loaded page: no second navigation. Collect before audits so audit
    // traffic cannot inflate the Resource Timing inventory.
    if (perfResources) { record.performanceResources = await perfResources.collect(); mark('performance-resources'); }

    if (status >= 200 && status < 400 && (response?.headers()['content-type'] ?? '').includes('html')) {
      // Best-effort and read-only: taken before the audits so it describes the page as loaded.
      if (target.componentSignatures?.length) {
        try { record.componentObservation = await runComponentObservation(page, target.componentSignatures); } catch { /* observation must never fail a page */ }
      }
      if (runs('axe')) {
        record.axe = await runAxe(page);
        mark('axe');
        // Element + semantic evidence is collected once here, while the page is
        // open, and rides along with the same capped examples every report, API
        // and export already reads. A failure must not fail the page.
        try {
          await attachElementEvidence(page, record.axe);
        } catch (error) {
          record.axe.element_evidence = {
            status: 'unavailable',
            reason: `collection-failed: ${String(error?.message ?? error).slice(0, 120)}`,
          };
        }
        if (target.componentSignatures?.length) {
          try { await annotateComponentExamples(page, target.componentSignatures, record.axe); } catch { /* best effort */ }
        }
      }
      if (runs('alfa')) {
        logMemory(`before alfa ${urlPath}`);
        record.alfa = await runAlfa(page);
        mark('alfa');
        logMemory(`after alfa ${urlPath}`);
      }
      if (runs('plain-language')) { record.plainLanguage = await runPlainLanguage(page, { extraAllowlist: target.spelling_allowlist ?? [], spellingLocale: target.spelling_locale }); mark('plain-language'); }
      if (runs('deprecated-html')) { record.deprecatedHtml = await runDeprecatedHtml(page); mark('deprecated-html'); }
      if (runs('resources')) {
        record.resources = await runResources(page, recUrl);
        mark('resources');
        logMemory(`after resources ${urlPath}`);
      }
      if (imgCollector) {
        const imgs = await runImages(page, recUrl);
        record.images = { ...imgs, images: imgCollector.collect(imgs.images) };
        mark('images');
        logMemory(`after images ${urlPath}`);
      }
      if (runs('standards')) { record.standards = await runStandards(page); mark('standards'); }
      // Security is per-origin (headers/TLD/security.txt), so check it only
      // when this page is in the sample; aggregate keeps the latest result.
      if (runs('security')) {
        securityResult ??= await runSecurity(siteOrigin, target.user_agent, target.nav_timeout_ms, { httpsProblem: canonical.httpsProblem, governmentDomains: target.governmentDomains });
        record.security = securityResult;
        mark('security');
      }
      if (runs('public-interest')) {
        publicInterestResult ??= await runPublicInterest(siteOrigin, target.domain, target.user_agent);
        record.publicInterest = publicInterestResult;
        mark('public-interest');
      }
      // Offline/network resilience: opt-in cost (own browser context + up
      // to 2 navigations), so it defaults off via sampling rate 0 unless a
      // target explicitly enables it in config/targets.yml.
      if (runs('offline-resilience')) {
        offlineResilienceResult ??= await runOfflineResilience(browser, siteOrigin, target.user_agent, target.nav_timeout_ms);
        record.offlineResilience = offlineResilienceResult;
        mark('offline-resilience');
      }
      // Tech detection: identify CMS, frameworks, CDNs, analytics.
      // Runs on a small sample (default 10%) because the tech stack doesn't
      // change page-to-page; aggregate merges all detections for the week
      // into a unified result for the tech page.
      if (runs('tech')) {
        const pageHeaders = (await response?.allHeaders?.()) ?? {};
        record.tech = await runTech(page, pageHeaders);
        mark('tech');
      }

      // Third-party resource/JS cost: collected from the page's own network
      // and Resource Timing, before navigating away. Audit traffic shares the
      // page's origin so it doesn't add third-party origins.
      if (thirdParty) { record.thirdParty = await thirdParty.collect(); mark('third-party'); }

      // Lighthouse: only when this page is in lighthouse's sample AND its
      // own Chrome launched. The sample rate keeps the (slow) audit count
      // proportional to the week's pages.
      if (lighthouse?.available && (item.stableCohort || runs('lighthouse'))) {
        const lh = await lighthouse.audit(recUrl);
        if (lh) {
          record.lighthouse = lh;
          mark('lighthouse');
          log(`lighthouse ${urlPath} perf:${lh.scores.performance ?? '-'} a11y:${lh.scores.accessibility ?? '-'} seo:${lh.scores.seo ?? '-'}`);
        }
      }

      // One historical screenshot per page with findings (never per violation).
      // Capture while the page is open, before link discovery changes nothing
      // visually; the full-page image is bounded and can be masked.
      if (screenshotsEnabled && screenshotsTaken < screenshotConfig.max_per_run
        && ((record.axe?.violationCount ?? 0) > 0 || (record.alfa?.failedCount ?? 0) > 0)) {
        const shot = await capturePageScreenshot(page, {
          dir: path.join(DIRS.data, target.key, week, 'screenshots'),
          fileBase: recId,
          config: screenshotConfig,
        });
        record.screenshot = shot;
        if (shot.available) {
          screenshotsTaken++;
          runLog.screenshots.captured = screenshotsTaken;
          log(`screenshot ${urlPath} ${shot.width}x${shot.height}${shot.full_page ? '' : ' (viewport)'} ${Math.round(shot.bytes / 1024)}KB`);
        } else {
          log(`screenshot unavailable ${urlPath}: ${shot.reason}`);
        }
      }

      // Extract links once; use them for discovery (same-host,
      // depth-capped) and, if enabled, for link checking (all links).
      const hrefs = await page.evaluate(() =>
        Array.from(document.querySelectorAll('a[href]'), (a) => a.getAttribute('href'))
      );

      // Discovery: same-host only, depth-capped, URL-filtered.
      if (item.depth < target.max_crawl_depth) {
        let added = 0;
        for (const href of hrefs) {
          // Normalize against the canonical domain, not the test base-url.
          const norm = normalizeUrl(href, page.url(), host === 'localhost' || host === '127.0.0.1' ? host : new URL(`https://${target.domain}`).hostname, siteOrigin, target.urlIgnoreParams ?? []);
          if (norm && urlFilter(norm) && addPage(state, pageId(norm), norm, item.depth + 1)) added++;
        }
        if (added) log(`+${added} URLs discovered on ${urlPath}`);
      }

      // Link checking: collect absolute http(s) links from pages in
      // link-check's sample (resolved against the real page URL).
      if (checkLinksEnabled && runs('link-check')) {
        mark('link-check');
        for (const href of hrefs) {
          let abs;
          try {
            abs = new URL(href, page.url());
          } catch {
            continue;
          }
          if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
          abs.hash = '';
          const u = abs.toString();
          linksSeen.add(u);
          // Record every page that links to this URL, so a broken link can
          // be traced back to all the pages that need fixing (capped).
          let srcs = linkSources.get(u);
          if (!srcs) {
            srcs = new Set();
            linkSources.set(u, srcs);
          }
          if (srcs.size < 50) srcs.add(recUrl);
        }
      }
    }

    if (target.consentHandling && record.componentObservation) {
      const cfg = target.consentHandling;
      const seen = record.componentObservation.components.find((component) => component.id === cfg.component);
      const open = Boolean(seen && seen.visible_count > 0);
      if (open && !consentDone && runLog.consent.attempts < 3) {
        runLog.consent.attempts++;
        // Every audit above has already run, so this page was audited with the dialog open.
        const result = await runConsentAction(page, cfg).catch(() => ({ clicked: false }));
        record.consent = { state: result.clicked ? 'dialog_open_then_clicked' : 'dialog_open', choice: cfg.choice };
        if (result.clicked) { consentDone = true; runLog.consent.clicked_on = recId; }
      } else {
        record.consent = { state: open ? 'dialog_open' : consentDone ? 'after_decision' : 'no_dialog', choice: cfg.choice };
      }
    }

    fs.writeFileSync(path.join(pagesDir, `${recId}.json`), writePageRecord(target.key, recId, record, state.pages[recId].lastScannedWeek));
    runLog.scanned.push(recId);
    state.pages[recId].lastScannedWeek = week;
    state.pages[recId].lastScannedAt = record.scannedAt;
    state.pages[recId].lastStatus = status;
    state.pages[recId].failCount = 0;
    if (status >= 400) tally.blocked++;
    else {
      tally.ok++;
      consecutiveBlocks = 0;
      if (probeOnly) { delete state.blockedCooldown; saveState(target.key, state); }
    }
    log(`${status} ${urlPath} ${record.axe ? `axe:${record.axe.violationCount}` : ''} ${record.alfa ? `alfa:${record.alfa.failedCount}` : ''}`);
  } catch (err) {
    const msg = String(err);
    // A download (binary the HEAD check missed) is not a failure — record
    // it as a non-HTML page and move on, don't count it as an error.
    if (/Download is starting/i.test(msg)) {
      state.pages[item.id].lastScannedWeek = week;
      state.pages[item.id].lastStatus = 'non-html';
      fs.writeFileSync(
        path.join(pagesDir, `${item.id}.json`),
        JSON.stringify({ pageId: item.id, url: item.url, week, runId, scannedAt: new Date().toISOString(), status: 200, depth: item.depth, nonHtml: { contentType: 'download' } })
      );
      tally.non_html++;
      runLog.scanned.push(item.id);
      log(`skip non-HTML (download): ${urlPath}`);
    } else {
      if (/timeout/i.test(msg) || /TimeoutError/i.test(msg)) tally.timeout++;
      else tally.error++;
      state.pages[item.id].failCount = (state.pages[item.id].failCount ?? 0) + 1;
      state.pages[item.id].lastFailedWeek = week;
      runLog.errors.push({ pageId: item.id, url: item.url, error: msg.slice(0, 300) });
      log(`ERROR ${urlPath}: ${msg.slice(0, 120)}`);
    }
  } finally {
    await page.close().catch(() => {});
  }

  // Checkpoint state periodically so an interrupted run loses little,
  // without re-serializing the whole frontier on every page.
  if (++sincePersist >= STATE_SAVE_EVERY) {
    saveState(target.key, state);
    sincePersist = 0;
  }
  await new Promise((r) => setTimeout(r, delayMs));
}

// --- Link check (post-scan, capped and polite) ------------------------
logMemory('pre-link-check');
if (checkLinksEnabled && linksSeen.size > 0) {
  const cap = parseInt(process.env.VITAL_LINK_CHECK_CAP ?? '500', 10);
  log(`link-check: ${linksSeen.size} unique links seen; checking up to ${cap}`);
  const { checked, total, broken } = await checkLinks([...linksSeen], {
    userAgent: target.user_agent,
    timeoutMs: target.nav_timeout_ms,
    cap,
  });
  runLog.linkCheck = {
    total,
    checked,
    brokenCount: broken.length,
    broken: broken.map((b) => ({ url: b.url, status: b.status, reason: b.reason, foundOn: [...(linkSources.get(b.url) ?? [])] })),
  };
  log(`link-check: ${broken.length} broken of ${checked} checked`);
}
logMemory('post-link-check');

if (lighthouse) await lighthouse.close();

// Per-engine page counts for this run (coverage = enginesRun / scanned).
runLog.enginesRun = enginesRun;
runLog.tally = tally;
runLog.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(runsDir, `${runId}.json`), JSON.stringify(runLog, null, 1));
saveState(target.key, state);
try {
  syncObservationsFromState(target.key, target.domain, state, week);
} catch (error) {
  console.warn(`[${target.key}] last-observation index not updated: ${error.message}`);
}
logMemory('before-browser-close');
await browser.close();
logMemory('end');
const coverage = Object.entries(enginesRun).map(([e, n]) => `${e}:${n}`).join(' ');
const tallyStr = `ok:${tally.ok} blocked:${tally.blocked} timeout:${tally.timeout} robots:${tally.robots_skipped} url-filter:${tally.url_filtered} non-html:${tally.non_html} redirect:${tally.redirect} error:${tally.error}`;
log(`done: ${runLog.scanned.length} scanned | ${tallyStr}${coverage ? ` | ${coverage}` : ''}`);

/**
 * Cheap HEAD request to learn a URL's content-type before navigating, so
 * we can skip non-HTML resources (PDFs/binaries) instead of letting
 * Chromium try to download them. Returns the lowercased content-type, or
 * null if HEAD is unsupported/failed (then we fall back to navigating).
 */
/**
 * If this page's content is unchanged from the immediately preceding scan
 * (same fingerprint), write a small stub pointing at that week's full
 * record instead of duplicating it. Only checks the prior week — if that
 * week's detail has since been pruned, or this is the page's first scan,
 * writes the full record. See docs-internal/B2-dedup-design.md.
 */
function writePageRecord(domainKey, pageId, record, lastScannedWeek) {
  if (lastScannedWeek) {
    const prevPath = path.join(DIRS.data, domainKey, lastScannedWeek, 'pages', `${pageId}.json`);
    if (fs.existsSync(prevPath)) {
      const prev = JSON.parse(fs.readFileSync(prevPath, 'utf8'));
      if (!prev.unchanged && pageFingerprint(prev) === pageFingerprint(record)) {
        return JSON.stringify({
          pageId: record.pageId,
          url: record.url,
          week: record.week,
          runId: record.runId,
          scannedAt: record.scannedAt,
          status: record.status,
          unchanged: true,
          since: lastScannedWeek,
        });
      }
    }
  }
  return JSON.stringify(record);
}

async function headContentType(url, userAgent, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs ?? 15000, 15000));
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: ctrl.signal, headers: { 'user-agent': userAgent } });
    return (res.headers.get('content-type') || '').toLowerCase() || null;
  } catch {
    return null; // HEAD blocked/failed — let goto handle it (with the download catch)
  } finally {
    clearTimeout(timer);
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      out[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    }
  }
  return out;
}
