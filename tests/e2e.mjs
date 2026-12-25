#!/usr/bin/env node
/**
 * End-to-end test of the whole pipeline against a local fixture site:
 *
 *   1. Generate a 24-page site with known violations + sitemap + robots.
 *   2. "Week 1": scan with a small budget across two runs (verifies
 *      incremental coverage), then aggregate.
 *   3. Fix some violations in the fixtures.
 *   4. "Week 2": scan again, aggregate, and assert the week-over-week
 *      diff reports improvements.
 *
 * Run with: npm run test:e2e
 * Uses VITAL_WEEK to pin ISO weeks deterministically and a throwaway
 * config/state/data sandbox so it never touches real data.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { Audit } from '@siteimprove/alfa-test-utils';
import { Playwright as AlfaPlaywright } from '@siteimprove/alfa-playwright';
import { runAxe } from '../src/engines/axe.js';
import { runAlfa } from '../src/engines/alfa.js';
import { attachElementEvidence } from '../src/lib/element-evidence.js';
import { buildBugReports } from '../src/lib/bug-report.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const SANDBOX = path.join(ROOT, '.e2e-sandbox');
const SITE = path.join(SANDBOX, 'site');
const PORT = 8123;

// --- 0. Sandbox: run scan/aggregate from a copy so real config/state/data stay untouched.
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SITE, { recursive: true });
for (const d of ['src', 'node_modules', 'package.json', 'vendor']) {
  const p = path.join(ROOT, d);
  if (fs.existsSync(p)) fs.cpSync(p, path.join(SANDBOX, d), { recursive: true });
}
fs.mkdirSync(path.join(SANDBOX, 'config'));
// Copy the real config data files the engines/reports read (remediation
// tips, spelling allowlist) so the sandbox exercises them too. targets.yml
// is written below with test-specific values.
for (const f of ['remediation-tips.json', 'spelling-allowlist.txt']) {
  const src = path.join(ROOT, 'config', f);
  if (fs.existsSync(src)) fs.cpSync(src, path.join(SANDBOX, 'config', f));
}
fs.writeFileSync(
  path.join(SANDBOX, 'config', 'targets.yml'),
  `defaults:
  pages_per_run: 100
  max_pages_per_week: 1000
  delay_ms: 50
  nav_timeout_ms: 15000
  settle_delay_ms: 100
  max_crawl_depth: 4
  retention_weeks: 8
  user_agent: "vital-scans-e2e/0.1 (+local test)"
sampling:
  axe: 100
  alfa: 100
  plain-language: 100
  deprecated-html: 100
  resources: 100
  images: 100
  tech: 100
  third-party: 100
  link-check: 100
  standards: 100
  security: 100
  sustainability: 100
targets:
  - domain: localhost
    importance: 3
    priority_urls:
      - http://localhost:${PORT}/page-20.html
    component_signatures:
      - id: fixture-consent
        label: Fixture consent dialog
        class_prefixes: [qc-cmp2]
        attributes:
          - { name: data-cmp, value: consent }
      - id: fixture-banner
        label: Fixture cookie banner
        class_prefixes: [fx-cmp]
    consent_handling:
      component: fixture-banner
      choice: reject
      reject_selectors: ['#fx-reject']
      accept_selectors: ['#fx-accept']
      wait_ms: 200
    screenshots:
      enabled: true
      max_per_run: 5
      quality: 60
    page_families:
      - id: numbered-pages
        label: Numbered pages
        route: /page-*
`
);

// --- 1. Fixture site -------------------------------------------------
const PAGES = 24;
function writeSite({ fixed }) {
  const nav = Array.from({ length: PAGES }, (_, i) => `<li><a href="/page-${i + 1}.html">Page ${i + 1}</a></li>`).join('');
  for (let i = 1; i <= PAGES; i++) {
    const broken = !fixed && i % 3 === 0; // pages 3,6,9,... have violations in week 1
    fs.writeFileSync(
      path.join(SITE, `page-${i}.html`),
      `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Page ${i}</title>
${i % 2 === 0 || i % 3 === 0 ? '<meta name="generator" content="WordPress 6.5">\n' : ''}<script src="http://127.0.0.1:${PORT}/thirdparty.js"></script></head>
<body><main><h1>Page ${i}</h1>
${broken ? '<img src="/pixel.png"><input type="text"><p style="color:#aaa;background:#fff">low contrast</p><div class="qc-cmp2-container" role="dialog"><button class="qc-cmp2-toggle" data-cmp="consent"></button><button class="qc-cmp2-agree" data-cmp="consent">Fixture agree</button><p id="cmp-note" style="color:#aaa;background:#fff">consent note</p></div>' : `<img src="/pixel.png" alt="A test pixel"><label>Search <input type="text"></label><p>Readable text.</p>`}
<p>This is a short paragraph of ordinary readable prose written so the plain language engine has real sentences to score. It deliberately contains one mispelled word for the spell check to catch, and enough words to count as content rather than navigation.</p>
<p><a href="/files/report-${i}.pdf">Annual report (PDF)</a></p>
${fixed && i === 1 ? '<p><a href="/files/brand-new-week2.pdf">Newly added PDF</a></p>' : ''}
<iframe src="https://www.youtube.com/embed/abc${i}" title="Embedded video ${i}"></iframe>
<nav aria-label="All pages"><ul>${nav}</ul></nav></main>
<script>if(document.cookie.indexOf('fx_consent=')<0){var d=document.createElement('div');d.className='fx-cmp';d.setAttribute('role','dialog');d.setAttribute('aria-label','Cookies');d.innerHTML='<button id="fx-reject">Reject</button><button id="fx-accept">Accept</button>';document.body.appendChild(d);d.addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;document.cookie='fx_consent='+b.id+'; path=/';d.remove();});}</script></body></html>`
    );
  }
  fs.writeFileSync(
    path.join(SITE, 'index.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Fixture home</title>
<meta name="description" content="A fixture home page for the e2e test.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="canonical" href="http://localhost:${PORT}/"></head>
<body><main><h1>Fixture</h1><ul>${nav}</ul>
<p><a rel="me" href="https://mastodon.social/@fixture">Follow us on Mastodon</a></p>
<p><a href="/does-not-exist-404.html">A deliberately broken link</a></p>
<p><a href="/moved-page.html">A page that redirects to page 1</a></p>
<p><a href="/challenge.html">A page behind a firewall challenge</a></p></main></body></html>`
  );
  // 1x1 png
  fs.writeFileSync(path.join(SITE, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  // A "third-party" script: served from the same server but referenced via
  // 127.0.0.1 while pages load from localhost, so its registrable domain
  // differs and the third-party engine classifies it as third party.
  fs.writeFileSync(path.join(SITE, 'thirdparty.js'), 'window.__thirdparty = 1;\n');
  fs.writeFileSync(path.join(SITE, 'robots.txt'), `User-agent: *\nDisallow: /private/\n`);
  fs.writeFileSync(
    path.join(SITE, 'sitemap.xml'),
    `<?xml version="1.0"?><urlset>` +
      Array.from({ length: 10 }, (_, i) => `<url><loc>http://localhost:${PORT}/page-${i + 1}.html</loc></url>`).join('') +
      `</urlset>`
  );
  fs.mkdirSync(path.join(SITE, 'private'), { recursive: true });
  fs.writeFileSync(path.join(SITE, 'private', 'secret.html'), '<!DOCTYPE html><html><body>robots should block this</body></html>');
}

const serverScript = path.join(SANDBOX, 'server.mjs');
fs.writeFileSync(
  serverScript,
  `import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const SITE = ${JSON.stringify(SITE)};
const DOCS = ${JSON.stringify(path.join(SANDBOX, 'docs'))};
http.createServer((req, res) => {
  const reqPath = req.url.split('?')[0];
  if (reqPath === '/moved-page.html') { res.writeHead(301, { location: '/page-1.html' }); res.end(); return; }
  if (reqPath === '/challenge.html') { res.writeHead(202, { 'content-type': 'text/html', 'x-amzn-waf-action': 'challenge' }); res.end('<!DOCTYPE html><html><head><title>Challenge</title></head><body><img src="/x.png"></body></html>'); return; }
  // The generated report site is served too, so browser checks exercise the
  // same HTTP origin production uses (fetch() cannot read file:// URLs).
  const docsRequest = reqPath.startsWith('/docs/');
  const f = path.join(docsRequest ? DOCS : SITE, docsRequest ? reqPath.slice('/docs'.length) : reqPath === '/' ? 'index.html' : reqPath);
  if (fs.existsSync(f) && fs.statSync(f).isFile()) {
    res.setHeader('content-type', f.endsWith('.png') ? 'image/png' : f.endsWith('.js') ? 'application/javascript' : f.endsWith('.json') ? 'application/json' : f.endsWith('.css') ? 'text/css' : f.endsWith('.xml') ? 'application/xml' : f.endsWith('.txt') ? 'text/plain' : 'text/html');
    res.end(fs.readFileSync(f));
  } else {
    res.statusCode = 404; res.setHeader('content-type', 'text/html');
    res.end('<!DOCTYPE html><html lang="en"><head><title>404</title></head><body><h1>404</h1></body></html>');
  }
}).listen(${PORT}, () => console.log('ready'));
`
);
// The server must be a separate process: execFileSync blocks this
// process's event loop, so an in-process server would never respond.
const { spawn } = await import('node:child_process');
const server = spawn('node', [serverScript], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve, reject) => {
  server.stdout.on('data', (d) => d.toString().includes('ready') && resolve());
  server.on('exit', () => reject(new Error('fixture server died')));
  setTimeout(() => reject(new Error('fixture server start timeout')), 5000);
});

const run = (script, args, week) =>
  execFileSync('node', [script, ...args], {
    cwd: SANDBOX,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, VITAL_WEEK: week },
  }).toString();

const reportDir = (week) => path.join(SANDBOX, 'docs', 'reports', 'localhost', week);
const reportFile = (week, suffix) => {
  const name = fs.readdirSync(reportDir(week)).find((f) => f.endsWith(suffix));
  return name ? path.join(reportDir(week), name) : null;
};

const assert = (cond, msg) => {
  if (!cond) {
    console.error(`\u2717 FAIL: ${msg}`);
    server.kill();
    process.exit(1);
  }
  console.log(`\u2713 ${msg}`);
};

try {
  // --- 2. Week 1: two runs with budget 10 ----------------------------
  writeSite({ fixed: false });
  run('src/scan.js', ['--domain', 'localhost', '--budget', '10', '--base-url', `http://localhost:${PORT}`], '2026-W23');
  run('src/scan.js', ['--domain', 'localhost', '--budget', '40', '--base-url', `http://localhost:${PORT}`], '2026-W23');
  run('src/aggregate.js', [], '2026-W23');

  const w1 = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'summary.json')));
  assert(w1.pagesScanned >= PAGES, `week 1 covered all ${PAGES}+ pages across two runs (got ${w1.pagesScanned})`);
  assert(w1.axe.violationTotal > 0, `week 1 found axe violations (${w1.axe.violationTotal})`);
  assert(w1.alfa.failedTotal > 0, `week 1 found Alfa failures (${w1.alfa.failedTotal})`);
  assert('image-alt' in w1.axe.rules, 'image-alt rule recorded');
  // Shared-component attribution and page families (opt-in, additive).
  const sc = w1.sharedComponents;
  assert(sc && sc.rules['axe-core:button-name']?.classification === 'shared_component', `button-name inside the configured component is a verified shared-component finding (got ${sc?.rules?.['axe-core:button-name']?.classification})`);
  assert(sc.rules['axe-core:image-alt']?.classification === 'not_attributed', 'image-alt outside the component is not attributed to it');
  assert(sc.components[0].verified === true && sc.components[0].signals_observed.includes('class') && sc.components[0].signals_observed.includes('attribute'), 'component verified by two distinct signal types');
  const contrast = sc.rules['axe-core:color-contrast'];
  assert(contrast?.classification === 'mixed' && contrast.signals.includes('dom_ancestry'), `an element inside the component is attributed by DOM ancestry even though its selector shows none; one outside stays outside (got ${contrast?.classification} ${contrast?.signals})`);
  assert(Array.isArray(w1.componentClusters.top_action_ids_outside_components), 'outside-components action ids recorded');
  const obs = sc.components[0].observation;
  assert(obs && obs.pages_present > 0 && obs.pages_with_dialog === obs.pages_present && obs.pages_observed >= obs.pages_present, `component observation recorded (${JSON.stringify(obs)})`);
  assert(obs.pages_present < obs.pages_observed, 'fixed pages without the component record as not present');
  assert(obs.button_labels.some((l) => l.label === 'Fixture agree'), 'visible button label captured');
  const w1Runs = fs.readdirSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'runs')).map((f) => JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'runs', f))));
  assert(w1Runs.every((r) => r.browser?.userAgent && r.browser.viewport?.width === 1280), 'run log records the browser identity used');
  // Click-once consent handling: the fixture dialog is audited with the dialog open once per run, then dismissed through its own reject button.
  const w1Pages = fs.readdirSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages')).map((f) => JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages', f))));
  const consentCount = (state) => w1Pages.filter((r) => r.consent?.state === state).length;
  assert(consentCount('dialog_open_then_clicked') >= 1 && consentCount('dialog_open_then_clicked') <= w1Runs.length, `dialog audited open and then dismissed at most once per run (got ${consentCount('dialog_open_then_clicked')} for ${w1Runs.length} runs)`);
  assert(consentCount('after_decision') > consentCount('dialog_open_then_clicked') && consentCount('dialog_open') === 0, 'later pages in a run are audited after the decision, and no page is left with the dialog open');
  assert(w1Runs.every((r) => r.consent?.choice === 'reject' && (r.consent.clicked_on || r.consent.attempts >= 1)), 'run logs record the consent choice and where it was made');
  const banner = sc.components.find((c) => c.id === 'fixture-banner').observation;
  assert(banner && banner.pages_present === consentCount('dialog_open_then_clicked') && banner.pages_observed > banner.pages_present, `the banner is observed present only on the first page of each run (${JSON.stringify(banner)})`);
  assert(sc.consent_handling?.choice === 'reject' && sc.consent_handling.pages_by_state.after_decision > 0, 'summary records consent handling by state');
  assert(w1.pageFamilies && w1.pageFamilies.families[0].url_count >= PAGES && w1.pageFamilies.urls_total === w1.pagesScanned, 'page family counts cover the numbered pages without changing the URL total');
  assert(w1.sustainability && w1.sustainability.medianBytes > 0, 'sustainability metrics recorded');
  const w1PageFiles = fs.readdirSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages')).filter((f) => f.endsWith('.json'));
  const w1Page = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages', w1PageFiles[0]), 'utf8'));
  assert(w1Page.sustainability.measurement.schema_version === 'sustainability-measurement/1', 'page records carry measurement provenance');
  assert(/not observed client energy/.test(w1Page.sustainability.measurement.energy.basis), 'energy is model-derived, not observed');
  assert(/mixed/.test(w1Page.sustainability.measurement.legacy_bytes.basis), 'legacy byte basis is labelled mixed');
  assert(w1.sustainability.meanEnergyWh > 0 && w1.sustainability.meanCo2g > 0, 'both energy (Wh) and CO2 (g) recorded');
  // Energy and CO2 are linked by grid intensity (~494 g/kWh in the SWD model).
  const gPerKWh = w1.sustainability.meanCo2g / (w1.sustainability.meanEnergyWh / 1000);
  assert(gPerKWh > 100 && gPerKWh < 1000, `energy/CO2 ratio is a plausible grid intensity (got ${gPerKWh.toFixed(0)} g/kWh)`);
  // Plain language: words-per-page (nav excluded) and spelling.
  assert(w1.plainLanguage.medianWordsPerPage > 0, 'median words per page recorded (main content)');
  const misspelled = w1.plainLanguage.topMisspellings.map((m) => m.word);
  assert(misspelled.includes('mispelled'), `spell check caught the deliberate misspelling (got ${misspelled.join(', ')})`);
  assert(typeof w1.pagesAudited === 'number' && w1.pagesAudited > 0 && w1.pagesAudited <= w1.pagesScanned, 'unique pages audited recorded and bounded by pages scanned');
  assert(typeof w1.axe.medianViolations === 'number', 'median axe violations per page recorded');
  assert(typeof w1.alfa.medianFailures === 'number', 'median Alfa failures per page recorded');
  // axe rate is 100%, so it ran on every auditable (200-HTML) page; that
  // equals pagesAudited, which excludes error pages like the 404.
  assert(w1.coverage && w1.coverage.axe === w1.pagesAudited, 'per-engine coverage recorded (axe 100% of auditable pages)');
  // CSV exports of affected pages. Filenames may be date-prefixed (e.g.
  // "localhost_16Jun2026_axe-pages-with-violations.csv"), so match by suffix.
  const csvDir = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'csv');
  const csvFiles = fs.readdirSync(csvDir);
  const axePagesCsv = csvFiles.find((f) => f.endsWith('axe-pages-with-violations.csv'));
  assert(axePagesCsv, 'axe pages-with-violations CSV written');
  const imageAltCsvName = csvFiles.find((f) => f.endsWith('axe-core__image-alt.csv'));
  assert(imageAltCsvName, 'per-rule CSV written for image-alt');
  const imageAltCsv = path.join(csvDir, imageAltCsvName);
  const csvBody = fs.readFileSync(imageAltCsv, 'utf8');
  assert(csvBody.startsWith('url,instances'), 'CSV has a header row');
  assert(csvBody.split('\n').filter(Boolean).length - 1 === w1.axe.rules['image-alt'].pages, 'CSV lists every affected page');
  // Impact in the bug report: image-alt -> WCAG 1.1.1 -> vision groups.
  const bugs1Path = reportFile('2026-W23', 'bugs.json');
  assert(bugs1Path, 'bugs JSON written');
  const bugs1 = JSON.parse(fs.readFileSync(bugs1Path));
  const imgAltBug = bugs1.reports.find((r) => r.rule_id === 'image-alt');
  assert(imgAltBug.impact.groups.some((g) => /vision/i.test(g.group)), 'image-alt bug shows vision-impact groups');
  assert(imgAltBug.affected_pages_csv && imgAltBug.affected_pages_csv.endsWith('.csv'), 'bug report links its affected-pages CSV');
  assert(imgAltBug.remediation_tip && /alt/i.test(imgAltBug.remediation_tip), 'bug report carries a remediation tip');
  // Cross-engine consensus: unique issues are not the naive axe+alfa sum.
  assert(w1.consensus && w1.consensus.uniqueIssues > 0, 'consensus computed');
  assert(w1.consensus.uniqueIssues <= w1.consensus.rawAxe + w1.consensus.rawAlfa, 'unique issues never exceed the raw engine sum');
  assert(w1.consensus.consensus > 0, 'at least one issue caught by BOTH engines (image-alt / sia-r2)');
  // Resource catalog: PDFs and embedded media found and inventoried.
  assert(w1.resources && w1.resources.total > 0, 'resources cataloged');
  assert(w1.resources.byType.pdf > 0, 'PDF links cataloged');
  assert(w1.resources.byType['embedded-media'] > 0, 'embedded media (YouTube iframe) cataloged');
  const resourcesCsvPath = reportFile('2026-W23', 'resources.csv');
  assert(resourcesCsvPath, 'resources CSV written');
  // Resource ledger first-seen; in week 1 everything is new this week.
  const resLedger1 = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', 'resources.json')));
  const anyRes = Object.values(resLedger1.resources)[0];
  assert(anyRes && anyRes.firstSeen === '2026-W23', 'resource ledger tracks first-seen');
  // Findings ledger written with first/last-seen for this week.
  const ledger1 = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', 'findings.json')));
  const anyFinding = Object.values(ledger1.findings)[0];
  assert(anyFinding && anyFinding.firstSeen === '2026-W23' && anyFinding.lastSeen === '2026-W23', 'findings ledger tracks first/last-seen');
  assert(w1.linkCheck && w1.linkCheck.brokenCount >= 1, `link check found the broken link (${w1.linkCheck?.brokenCount ?? 0})`);
  const brokenLink = w1.linkCheck.broken.find((b) => b.url.includes('does-not-exist-404'));
  assert(brokenLink, 'the deliberately broken link is reported');
  // The broken link is traced back to the page(s) that link to it.
  assert(
    Array.isArray(brokenLink.foundOn) && brokenLink.foundOn.some((u) => u.endsWith('/') || u.includes('index')),
    `broken link records its source page(s) (got ${JSON.stringify(brokenLink.foundOn)})`
  );
  // Plain-language ran on every page; the fixture pages are link-heavy so
  // few will have enough prose to score, but the engine must have run and
  // recorded data on the page records.
  const sampleRec = JSON.parse(
    fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages', fs.readdirSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages'))[0]))
  );
  assert(sampleRec.plainLanguage && typeof sampleRec.plainLanguage.wordCount === 'number', 'plain-language engine ran and recorded data');

  // A page that redirects within the site is recorded once, under where it
  // lands; the redirecting URL is kept in the crawl state as a redirect.
  const w1Records = fs.readdirSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages', f))));
  assert(!w1Records.some((r) => r.url.endsWith('/moved-page.html')), 'a redirecting URL gets no page record of its own');
  assert(w1Records.filter((r) => r.url.endsWith('/page-1.html')).length === 1, 'the page it lands on is recorded once');
  const crawl1 = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'state', 'localhost', 'crawl.json')));
  const moved = Object.values(crawl1.pages).find((p) => p.url.endsWith('/moved-page.html'));
  assert(moved && moved.lastStatus === 'redirect' && moved.redirectTo.endsWith('/page-1.html'), `the redirecting URL is marked as a redirect (got ${JSON.stringify(moved)})`);
  const runsDir1 = path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'runs');
  const scannedTwice = fs.readdirSync(runsDir1)
    .map((f) => JSON.parse(fs.readFileSync(path.join(runsDir1, f))).scanned)
    .filter((ids) => new Set(ids).size !== ids.length);
  assert(scannedTwice.length === 0, 'no page is audited twice in one run, even when a redirect lands on it first');

  // A firewall challenge page is recorded as blocked and never audited.
  const challengeRec = w1Records.find((r) => r.url.endsWith('/challenge.html'));
  assert(challengeRec && challengeRec.blocked?.kind === 'challenge' && challengeRec.status === 202, `the challenge page is recorded as blocked (got ${JSON.stringify(challengeRec?.blocked)})`);
  assert(!challengeRec.axe && !challengeRec.alfa, 'no audit engine ran on the challenge page');
  assert(challengeRec.blocked.by.some((b) => b.startsWith('AWS WAF')), 'the firewall is named');
  assert(w1.access?.firewall?.pages === 1 && w1.access.level === 'ok', `access counts the block without calling the site blocked (got ${JSON.stringify(w1.access)})`);

  // Image inventory: every page has a <img src="/pixel.png">, so images engine
  // should record at least one image per page with src and hasAlt fields.
  const pagesDir = path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'pages');
  const htmlPageRecs = fs.readdirSync(pagesDir)
    .map((f) => JSON.parse(fs.readFileSync(path.join(pagesDir, f))))
    .filter((r) => r.status === 200 && r.images);
  assert(htmlPageRecs.length > 0, 'at least one page record has images data');
  const imgRec = htmlPageRecs[0].images;
  assert(imgRec && Array.isArray(imgRec.images), 'images field is an array');
  assert(imgRec.images.length > 0, 'at least one image recorded per page');
  const firstImg = imgRec.images[0];
  assert(typeof firstImg.src === 'string' && firstImg.src.includes('pixel.png'), 'image src recorded');
  assert('hasAlt' in firstImg, 'hasAlt field present on image record');
  assert(typeof firstImg.isDecorative === 'boolean', 'isDecorative field present');

  // Tech detection: the <meta name="generator" content="WordPress 6.5"> on
  // page 2 should be picked up by the Wappalyzer fingerprints.
  const techPageRecs = fs.readdirSync(pagesDir)
    .map((f) => JSON.parse(fs.readFileSync(path.join(pagesDir, f))))
    .filter((r) => r.status === 200 && r.tech);
  assert(techPageRecs.length > 0, 'at least one page record has tech data');
  const techResult = techPageRecs.find((r) => r.url.endsWith('/page-2.html'))?.tech;
  assert(Array.isArray(techResult) && techResult.length > 0, 'tech detection returned at least one technology');
  assert(techResult.some((t) => /wordpress/i.test(t.name)), 'WordPress detected via meta generator tag');

  // Tech ↔ finding join: WordPress runs on the even pages and every third
  // page, which includes every broken page, so image-alt is only ever on
  // WordPress pages. The comparison needs pages without it too.
  assert(w1.techFindings && w1.techFindings.model, 'techFindings model recorded in summary');
  assert(w1.techFindings.model.tech.WordPress >= 5, 'WordPress co-occurrence has enough page support');
  assert('axe:image-alt' in w1.techFindings.model.finding, 'image-alt tracked as a finding key');
  assert(
    w1.techFindings.associations.some((a) => /wordpress/i.test(a.tech) && a.finding === 'axe:image-alt'),
    'WordPress ↔ image-alt association surfaced'
  );
  const techFindingsPage = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'tech-findings.html');
  assert(fs.existsSync(techFindingsPage), 'tech-findings.html sub-page written');
  const tfHtml = fs.readFileSync(techFindingsPage, 'utf8');
  // findingLabel() renders the human-readable rule label, not the raw id,
  // so match the plain-language text for axe:image-alt.
  assert(/WordPress/.test(tfHtml) && /meaningful alt attribute/.test(tfHtml), 'tech-findings page lists WordPress and the image-alt finding');
  assert(/<a href="accessible\.html#VS-[^"]+">[^<]*meaningful alt attribute/.test(tfHtml), 'each finding links to its full report on the Accessibility page');
  assert(/only with it/.test(tfHtml), 'a finding never seen without WordPress says so');
  const w1index = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'index.html'), 'utf8');
  assert(/href="tech-findings.html">Tech/.test(w1index), 'subnav links to tech-findings page');
  assert(/class="note scope-summary">[^<]*distinct URLs scanned[^<]*verified shared-component findings[^<]*<a href="accessible\.html#h-scope">/.test(w1index), 'landing page carries the scope summary with a link to the Scope of analysis');
  const w1acc = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'accessible.html'), 'utf8');
  const w1explore = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'explore.html'), 'utf8');
  assert(/All findings this week/.test(w1explore), 'explorer has a static findings index');
  assert(/id="explorer-filters"/.test(w1explore) && /id="explorer-detail"/.test(w1explore), 'explorer has filters and a detail panel slot');
  assert(/<label for="explorer-widget">Widget type<\/label>/.test(w1explore), 'explorer separates widget type from component');
  assert(/id="h-explorer-widgets">By widget type/.test(w1explore), 'explorer has a widget grouping table');
  assert(/id="h-explorer-components">By component/.test(w1explore), 'explorer has a component grouping table');
  const week1BugsPath = reportFile('2026-W23', '_bugs.json');
  assert(week1BugsPath, 'bugs.json published');
  const week1Bugs = JSON.parse(fs.readFileSync(week1BugsPath, 'utf8'));
  const shotBug = week1Bugs.reports.find((bug) => bug.screenshot?.available && bug.element?.rect_page);
  assert(shotBug, 'a finding carries screenshot metadata with page coordinates');
  const dataShots = fs.readdirSync(path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'screenshots'));
  const docsShots = fs.readdirSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'screenshots'));
  assert(dataShots.length > 0 && dataShots.length <= 10, `screenshots bounded per run (${dataShots.length} across two runs)`);
  assert(docsShots.length > 0, 'screenshots copied into the published report');
  assert(/explore\.html#VS-/.test(w1acc), 'each finding links to the explorer');
  assert(/Highlight on site/.test(w1acc) && /#vital-inspect=/.test(w1acc), 'findings link to a live highlight payload');
  assert(/class="bookmarklet-link bookmarklet-button" href="javascript:/.test(w1acc), 'the VITAL Inspect bookmarklet is offered');
  assert(/bookmarklet-visual/.test(w1acc), 'the bookmarks-bar visual is present');
  assert(/Copy bookmarklet/.test(w1acc), 'the manual bookmarklet fallback is present');
  assert(/class="inspect-copy" data-inspect-code="/.test(w1acc), 'a URL-free inspection code is available');
  assert(/id="live-inspect-help" class="live-inspect-help" open>/.test(w1acc), 'the bookmarklet install section has a stable anchor and is open by default');
  assert(/class="note scope-summary">/.test(w1acc) && /Shared component: Fixture consent dialog \(verified\)/.test(w1acc), 'accessibility page leads with the scope summary and badges verified shared-component actions');
  assert(!/\d+ot /.test(w1acc.replace(/<[^>]+>/g, ' ')), 'no corrupted placeholder text');
  assert(/id="h-scope-regions">Findings by page region/.test(w1acc), 'accessibility page groups findings by region');
  assert(/<th scope="row">main \(unnamed\)<\/th>/.test(w1acc), 'main is a region row');
  assert(/could not be located by the scanner/.test(w1acc), 'findings without element evidence are counted separately');
  assert(/Download region CSV/.test(w1acc), 'region grouping links its CSV export');
  const regionsCsv = fs.readdirSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23'))
    .find((name) => /_regions\.csv$/.test(name));
  assert(!!regionsCsv, 'regions.csv is written');
  const regionsCsvText = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', regionsCsv), 'utf8');
  assert(/^region,role,name,unclassified,findings/.test(regionsCsvText), 'regions.csv has the documented header');

  // Third-party JS: every page loads a script from 127.0.0.1 while the page
  // itself is on localhost — a different registrable domain — so the engine
  // classifies it as a third-party script vendor.
  const tpPageRec = fs.readdirSync(pagesDir)
    .map((f) => JSON.parse(fs.readFileSync(path.join(pagesDir, f))))
    .find((r) => r.status === 200 && r.thirdParty && r.thirdParty.thirdPartyOrigins > 0);
  assert(tpPageRec, 'a page record has third-party data with at least one origin');
  assert(tpPageRec.thirdParty.totalThirdPartyScripts >= 1, 'third-party script counted');
  assert(tpPageRec.thirdParty.origins.some((o) => o.scripts > 0), 'an origin served a script');
  // Summary rollup + ledger.
  assert(w1.thirdParty && w1.thirdParty.vendors.length >= 1, 'third-party rollup recorded in summary');
  const scriptVendor = w1.thirdParty.vendors.find((v) => v.isScriptVendor);
  assert(scriptVendor, 'a script vendor surfaced in the rollup');
  // firstSeen lives in the committed ledger (annotated in-memory for the
  // report, after summary.json is written — same pattern as the link ledger).
  const tpLedger = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', 'third-parties.json')));
  assert(Object.keys(tpLedger.vendors).length >= 1, 'third-party ledger committed with vendors');
  assert(tpLedger.vendors[scriptVendor.origin]?.firstSeen === '2026-W23', 'vendor first-seen recorded in ledger');
  // Sub-page + CSV + subnav.
  const tpPage = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'third-parties.html');
  assert(fs.existsSync(tpPage), 'third-parties.html sub-page written');
  const tpHtml = fs.readFileSync(tpPage, 'utf8');
  assert(/third parties/i.test(tpHtml) && /Median bytes/.test(tpHtml), 'third-party page has the vendor table');
  assert(/href="third-parties.html">Third parties/.test(w1index), 'subnav links to third-party page');
  const thirdPartyCsvPath = reportFile('2026-W23', 'third-party.csv');
  assert(thirdPartyCsvPath, 'third-party CSV written');
  const tpCsv = fs.readFileSync(thirdPartyCsvPath, 'utf8');
  assert(tpCsv.startsWith('origin,is_script_vendor,pages'), 'third-party CSV has expected header');

  const state = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'state', 'localhost', 'crawl.json')));
  assert(!Object.values(state.pages).some((p) => p.url.includes('/private/')), 'robots.txt disallow respected');

  // Priority URL handling: page-20 was configured as a priority URL and is
  // marked priority in state, and was scanned in the FIRST run (budget 10)
  // even though it would otherwise be deep in the queue.
  const prio = Object.values(state.pages).find((p) => p.url.includes('/page-20.html'));
  assert(prio && prio.priority === true, 'configured priority URL is flagged in state');
  const runsDir = path.join(SANDBOX, 'data', 'localhost', '2026-W23', 'runs');
  const runFiles = fs.readdirSync(runsDir).filter((f) => /T.*Z.*\.json$/.test(f)).sort();
  const firstRun = JSON.parse(fs.readFileSync(path.join(runsDir, runFiles[0])));
  const prioId = Object.keys(state.pages).find((id) => state.pages[id].url.includes('/page-20.html'));
  assert(firstRun.scanned.includes(prioId), 'priority URL scanned in the first run (budget 10), not deferred');
  assert(runFiles.length === 2, 'two run logs recorded for week 1');

  // --- 3. Week 2: violations fixed ------------------------------------
  writeSite({ fixed: true });
  run('src/scan.js', ['--domain', 'localhost', '--budget', '100', '--base-url', `http://localhost:${PORT}`], '2026-W24');
  // PDF check results as the pdf-audit workflow writes them (it needs
  // pdf-crawler's Python checker, so the e2e run supplies them).
  const pdfBase = `http://localhost:${PORT}/files`;
  const checks = (o) => ({ tagged: 'fail', title: 'pass', language: 'pass', bookmarks: null, taggedContent: 'fail', figuresAlt: null, headings: null, lists: null, tables: null, forms: null, taggedForms: null, taggedAnnotations: null, emptyText: 'fail', protected: 'pass', ...o });
  fs.writeFileSync(path.join(SANDBOX, 'data', 'localhost', 'pdf-audit.json'), JSON.stringify({
    domain: 'localhost',
    checker: { name: 'pdf-crawler', ref: '9f079bac419b9d2b62cc325c5589df012a99e251' },
    pdfs: {
      [`${pdfBase}/report-1.pdf`]: { status: 'analysed', checkedAt: '2026-06-12T22:41:00Z', week: '2026-W24', attempts: 0, report: { accessible: false, title: 'Annual report 1', pages: 12, published: '2025-04-01', checks: checks() } },
      [`${pdfBase}/report-2.pdf`]: { status: 'error', checkedAt: '2026-06-12T22:41:00Z', week: '2026-W24', attempts: 1, httpStatus: 404, errors: ['HTTP 404'] },
    },
  }));
  run('src/aggregate.js', [], '2026-W24');

  const weekly = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'docs', 'data', 'localhost', 'weekly.json')));
  assert(weekly.series.length === 2, 'trend series has two weeks');
  // Trend series is also exported as a flat CSV beside weekly.json (WP4).
  const trendsCsvPath = path.join(SANDBOX, 'docs', 'data', 'localhost', 'trends.csv');
  assert(fs.existsSync(trendsCsvPath), 'trends.csv exported for the History page');
  const trendsCsv = fs.readFileSync(trendsCsvPath, 'utf8').trim().split('\n');
  assert(/^week,/.test(trendsCsv[0]) && trendsCsv.length === 3, 'trends.csv has a header + one row per week');
  const w2 = weekly.series[1];
  const diff = weekly.diffs['2026-W24'];
  assert(w2.axe.violationTotal < w1.axe.violationTotal, `week 2 axe violations dropped (${w1.axe.violationTotal} -> ${w2.axe.violationTotal})`);
  assert(diff.axe.violationDelta < 0, 'diff reports axe improvement');
  assert(diff.axe.resolved.includes('image-alt'), 'image-alt reported as resolved');

  // Findings ledger: image-alt was seen in W23 but not W24 (fixed), so its
  // lastSeen stays W23; a finding present both weeks spans W23->W24.
  const ledger2 = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', 'findings.json')));
  const imageAlt = Object.values(ledger2.findings).find((f) => f.ruleId === 'image-alt');
  assert(imageAlt && imageAlt.firstSeen === '2026-W23' && imageAlt.lastSeen === '2026-W23', 'resolved finding keeps its last-seen week');

  // Resource ledger: the week-2-only PDF is flagged firstSeen W24; the
  // week-1 PDFs are not new in week 2.
  const resLedger2 = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', 'resources.json')));
  const newPdf = Object.entries(resLedger2.resources).find(([url]) => url.includes('brand-new-week2.pdf'));
  assert(newPdf && newPdf[1].firstSeen === '2026-W24', 'newly added PDF is first-seen in week 2');
  const oldPdf = Object.entries(resLedger2.resources).find(([url]) => url.includes('report-1.pdf'));
  assert(oldPdf && oldPdf[1].firstSeen === '2026-W23', 'week-1 PDF keeps its earlier first-seen');
  const w2summary = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', '2026-W24', 'summary.json')));
  // (summary.json omits newThisWeek; verify via the ledger above. The
  // report's "New this week" list is driven by the same firstSeen check.)
  assert(w2summary.resources.total > 0, 'week 2 resources cataloged');

  // --- 4. Reports ------------------------------------------------------
  const reportPath = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W24', 'index.html');
  const report = fs.readFileSync(reportPath, 'utf8');
  assert(report.includes('Changes since 2026-W23'), 'report includes week-over-week section');
  assert(report.includes('Comparable accessibility change'), 'report includes the matched-page comparison section');
  assert(w2summary.comparison?.engines?.axe?.status === 'comparable', 'week 2 records a comparable matched-page axe comparison');
  assert(w2summary.comparison.engines.axe.matched_pages > 0, 'the week 2 matched-page axe cohort is not empty');
  assert(report.includes('lang="en"') && report.includes('Skip to content'), 'report has basic accessibility scaffolding');
  // Theme toggle: action-describing aria-label, sun+moon icons, no-flash script.
  assert(report.includes('id="theme-toggle"') && /aria-label="Theme: Switch to (dark|light) mode"/.test(report), 'theme toggle present with action label');
  assert(report.includes('icon-sun') && report.includes('icon-moon'), 'toggle has sun and moon icons');
  assert(report.includes("data-theme") && report.includes('vital-theme'), 'no-flash theme script + persistence present');
  assert(fs.existsSync(path.join(SANDBOX, 'docs', 'index.html')), 'dashboard generated');
  assert(fs.existsSync(path.join(SANDBOX, 'docs', 'style.css')), 'stylesheet generated');
  assert(fs.existsSync(path.join(SANDBOX, 'docs', 'favicon.svg')), 'SVG favicon generated');
  assert(fs.existsSync(path.join(SANDBOX, 'docs', 'favicon.png')), 'PNG favicon fallback generated');
  assert(report.includes('rel="icon"') && report.includes('favicon.svg'), 'report advertises the SVG favicon');
  assert(report.includes('favicon.png'), 'report advertises the PNG fallback');
  assert(report.includes('class="brand-mark"') && report.includes('alt=""'), 'header brand mark is decorative');
  // Scorecard on the domain report; trend charts live on the History page (WP2).
  assert(/class="scorecard"/.test(report) && /class="score"/.test(report) && !/class="grade grade-[A-F]"/.test(report), 'domain report shows a numeric score without a letter grade');
  assert(report.includes('How much was tested') && report.includes('Coverage is not the same as conformance'), 'domain report has a plain-language coverage summary');
  assert(/id="h-coverage-summary"/.test(report), 'coverage summary has a stable heading anchor');
  assert(/href="history\.html"/.test(report) && /History &amp; Trends/.test(report), 'overview links to the History & Trends page');
  const historyPage = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W24', 'history.html'), 'utf8');
  assert(historyPage.includes('id="h-history-a11y"') && /class="linechart/.test(historyPage), 'History page shows multi-week trend charts');
  // ParaCharts is opt-in (interactive_charts): by default the trend charts are
  // the static SVG + data table only, with no manifest, no loader and no
  // runtime in docs/. The opt-in markup is covered by the unit tests.
  assert(/class="linechart chart-fallback"/.test(historyPage), 'trend charts are drawn as static SVG');
  assert(!/data-parachart="/.test(historyPage) && !/paracharts\.js/.test(historyPage), 'no ParaCharts manifest or loader by default');
  assert(!fs.existsSync(path.join(SANDBOX, 'docs', 'paracharts.js')), 'the 2.8 MB ParaCharts runtime is not copied into docs/ by default');
  // Rolling inventory committed and surfaced. Every fixture page carries a
  // fixed Alfa failure the fixture never resolves (see writeSite), so every
  // page still has hasIssues:true in week 2 even though the axe violation
  // toggled by `fixed: true` is gone — inventory rows are keyed off ANY
  // engine's finding, not just axe. That means every page keeps a full row
  // (repro evidence: pageId, last engine failure counts), none is folded
  // into cleanCount/fixed here — this fixture doesn't happen to exercise
  // that path, it's covered by the inventory.js unit tests instead.
  const inv = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', 'inventory.json')));
  // PAGES numbered fixture pages + the homepage itself.
  assert(Object.keys(inv.pages).length === PAGES + 1, `every known page still has a row (persistent Alfa failure) (${Object.keys(inv.pages).length})`);
  assert(Object.keys(inv.fixed).length === 0, `no page fully cleared all engines in this fixture (${Object.keys(inv.fixed).length})`);
  const totalKnownPages = Object.keys(inv.pages).length + Object.keys(inv.fixed).length + (inv.cleanCount ?? 0);
  assert(totalKnownPages >= PAGES, `inventory summary still accounts for all known pages (${totalKnownPages})`);
  assert(/unique pages have been scanned at least once/.test(report), 'report cites total known pages from inventory');
  const observations = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', 'observations.json')));
  assert(Object.keys(observations.urls).length >= PAGES + 1, 'last-observation index covers discovered URLs');
  assert(Object.values(observations.urls).every((entry) => typeof entry.outcome === 'string'), 'every observation has an explicit outcome');
  assert(Object.values(observations.urls).some((entry) => entry.clean === true || entry.clean === false), 'clean-for-automated-engines is explicit for audited URLs');
  // ScanGov-style standards + security engines.
  assert(w1.security && w1.security.checks.some((c) => c.id === 'https'), 'security checks recorded (per origin)');
  assert(w1.security.checks.find((c) => c.id === 'gov-tld').pass === false, 'localhost is not a .gov (TLD check works)');
  assert(w1.standards && w1.standards.checks.some((c) => c.id === 'canonical'), 'standards checks recorded (per page)');
  assert(w1.standards.checks.find((c) => c.id === 'title').rate === 100, 'every page has a title (standard passes 100%)');
  assert(w1.standards.social.some((s) => s.platform === 'mastodon'), 'Mastodon social link detected');
  const standardsPage = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W24', 'standards.html'), 'utf8');
  assert(/id="h-standards"/.test(standardsPage), 'standards sub-page (Findable) has a web-standards section');
  // Security + public-interest moved to their own Trustworthy page.
  const securityPage = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W24', 'security.html'), 'utf8');
  assert(/id="h-security"/.test(securityPage), 'security sub-page (Trustworthy) has a security & public-interest section');
  assert(!/id="h-security"/.test(standardsPage), 'security content is not duplicated on the standards page');
  // Downloadable per-domain JSON: a single snapshot of everything known.
  const domainJsonPath = path.join(SANDBOX, 'docs', 'data', 'localhost', 'domain.json');
  assert(fs.existsSync(domainJsonPath), 'domain.json export written');
  const domainJson = JSON.parse(fs.readFileSync(domainJsonPath, 'utf8'));
  assert(domainJson.pages.length >= PAGES, 'domain.json lists every known URL');
  assert(domainJson.pages[0].url && 'axeViolations' in domainJson.pages[0], 'pages carry last-known status');
  assert(domainJson.findings && typeof domainJson.findings === 'object', 'domain.json includes the findings ledger');
  assert(domainJson.weekly.series.length === 2, 'domain.json includes the multi-week series');
  assert(domainJson.latestScore && typeof domainJson.latestScore.score === 'number', 'domain.json includes the latest score');
  assert(/data\/localhost\/domain\.json/.test(report), 'report links the JSON download');
  // Dashboard: leaderboard score + trajectory + cross-domain chart.
  const dash = fs.readFileSync(path.join(SANDBOX, 'docs', 'index.html'), 'utf8');
  assert(/<th\b[^>]*scope="col"[^>]*>\s*Score\s*<\/th>/.test(dash) && /<td class="num">\d+<\/td>/.test(dash), 'dashboard leaderboard shows numeric scores');
  assert(/class="traj traj-/.test(dash), 'dashboard shows trajectory arrows');
  assert(dash.includes('all domains') && dash.includes('linechart'), 'dashboard has cross-domain overlay chart');
  assert(/id="h-worst"/.test(dash), 'dashboard has fleet-wide worst-offenders section');
  // Dashboard uses the trailing-7-day window ("Pages audited (7d)" header).
  assert(/Pages audited \(7d\)/.test(dash), 'dashboard column reflects the rolling 7-day window');
  // Archive page exists and lists weeks; subnav links to it.
  const pdfsPage = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W24', 'pdfs.html'), 'utf8');
  assert(/<a class="url" href="http:\/\/localhost:\d+\/files\/report-1\.pdf"[^>]*>report-1\.pdf<\/a><br><span class="bug-meta">Annual report 1<\/span>/.test(pdfsPage), 'PDFs page lists a checked PDF with its title');
  assert(/<span class="error">Issues found<\/span>/.test(pdfsPage) && /<span class="error">Fail<\/span>/.test(pdfsPage), 'PDF results are text');
  assert(/id="h-pdfs-errors"/.test(pdfsPage) && /<td>HTTP 404<\/td>/.test(pdfsPage), 'a PDF that could not be checked says why');
  assert(/Checks are off for this site/.test(pdfsPage), 'the page says how to run checks where pdf_audit is off');
  assert(/<code>9f079ba<\/code>/.test(pdfsPage), 'the checker commit is named');
  const pdfCsv = fs.readdirSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W24')).find((f) => f.endsWith('_pdfs.csv'));
  assert(pdfCsv && pdfsPage.includes(`href="${pdfCsv}"`), 'the PDFs CSV is written and linked');
  const oldPdfs = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'pdfs.html'), 'utf8');
  assert(/latest week/.test(oldPdfs) && !/report-1\.pdf/.test(oldPdfs), 'an older week points to the latest instead of repeating current results');

  const archivePath = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W24', 'archive.html');
  assert(fs.existsSync(archivePath), 'archive page written');
  const archiveHtml = fs.readFileSync(archivePath, 'utf8');
  assert(/2026-W23/.test(archiveHtml) && /2026-W24/.test(archiveHtml), 'archive lists both weeks');
  assert(/Raw evidence/.test(archiveHtml) && /Evidence details/.test(archiveHtml), 'archive links each week to its raw-evidence state');
  const evidencePath = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W24', 'evidence.html');
  assert(fs.existsSync(evidencePath), 'per-week evidence/tombstone page written');
  const evidenceHtml = fs.readFileSync(evidencePath, 'utf8');
  assert(/No verified archive recorded/.test(evidenceHtml), 'without an archive the evidence page is an honest tombstone');
  assert(!/http-equiv="refresh"/i.test(evidenceHtml), 'the evidence page does not redirect to a newer finding');
  assert(fs.existsSync(path.join(SANDBOX, 'docs', 'api', 'v1', 'archives', 'index.json')), 'machine-readable archive index written');
  assert(fs.existsSync(path.join(SANDBOX, 'docs', 'api', 'v1', 'localhost', 'archives.json')), 'per-domain archive index written');

  // Consistent navigation: every sub-page is written for the week, and every
  // page (including archive.html) carries the identical full subnav. A
  // criterion with no data this week still renders, with an empty-state page.
  const weekDir = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23');
  const SUBPAGES = ['index', 'accessible', 'explore', 'standards', 'security', 'errors', 'fast', 'findable', 'tech', 'tech-findings', 'third-parties', 'images', 'pdfs', 'history', 'archive'];
  const navOf = (html) => {
    const m = html.match(/<nav class="subnav"[\s\S]*?<\/nav>/);
    if (!m) return null;
    return [...m[0].matchAll(/<(?:a[^>]*>|li[^>]*>)([^<]+)<\/(?:a|li)>/g)].map((x) => x[1].trim()).filter(Boolean).join('|');
  };
  // The 2026-W23 archive.html lives in the 2026-W24 dir (written at latest week);
  // check the per-week pages in this week's dir.
  let referenceNav = null;
  for (const p of SUBPAGES) {
    if (p === 'archive') continue; // archive.html is written in the latest-week dir
    const f = path.join(weekDir, `${p}.html`);
    assert(fs.existsSync(f), `sub-page ${p}.html is written (consistent nav, no 404)`);
    const nav = navOf(fs.readFileSync(f, 'utf8'));
    assert(nav && nav.split('|').length === SUBPAGES.length, `${p}.html has the full ${SUBPAGES.length}-item subnav`);
    if (referenceNav === null) referenceNav = nav;
    assert(nav === referenceNav, `${p}.html subnav is identical to the others`);
  }
  // archive.html (in the W24 dir) must carry the same full nav too.
  assert(navOf(archiveHtml) === referenceNav, 'archive.html has the identical full subnav');
  // Lighthouse is sampled and may have no data in the e2e: its page must still
  // exist with the nav (empty-state), proving the no-404 guarantee.
  const lhHtml = fs.readFileSync(path.join(weekDir, 'fast.html'), 'utf8');
  assert(/class="subnav"/.test(lhHtml), 'fast.html (possibly empty) still has the subnav');
  // Renamed pages keep a redirect stub at the OLD basename so existing deep
  // links (e.g. accessibility.html#VS-…) still resolve, hash preserved.
  const stub = fs.readFileSync(path.join(weekDir, 'accessibility.html'), 'utf8');
  assert(/http-equiv="refresh"[^>]*url=accessible\.html/.test(stub), 'old accessibility.html is a redirect stub to accessible.html');
  assert(/location\.replace\("accessible\.html" \+ location\.hash\)/.test(stub), 'redirect stub preserves the URL fragment');

  // Week-1 report (has violations): "Fix these first" + evidence CSVs.
  const w1report = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'index.html'), 'utf8');
  const w1a11y = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'accessible.html'), 'utf8');
  const w1errors = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'errors.html'), 'utf8');
  assert(/id="h-fixfirst"/.test(w1report), 'domain report has a "Fix these first" section');
  assert(/href="archive.html">Archive/.test(w1report), 'subnav links to the archive');
  // Affected-pages display: bug reports on accessibility.html list page URLs
  // inline (in <ul class="affected">) when there are <=25 affected pages.
  assert(/class="affected"/.test(w1a11y), 'bug reports list affected page URLs inline when there are <=25');
  // Anchor links on section headings (shareable, copy-safe via CSS ::before).
  assert(/<a class="anchor" href="#h-axe"/.test(w1a11y), 'section headings have shareable anchor links');
  // Bug-report filter: severity + WCAG category controls and data attributes,
  // plus the no-JS-safe filter script.
  assert(/class="bug-filter"/.test(w1a11y) && /id="filter-sev"/.test(w1a11y) && /id="filter-cat"/.test(w1a11y), 'accessibility page has severity + category filter controls');
  assert(/<details[^>]*class="bug[^"]*"[^>]*data-severity=/.test(w1a11y), 'bug blocks carry data-severity for filtering');
  // Engine rule tables are collapsed by default (bugs above are the focus);
  // the axe section is retitled "Deque axe-core findings".
  assert(/Deque axe-core findings/.test(w1a11y), 'axe section retitled "Deque axe-core findings"');
  assert(/<details class="engine-findings">\s*<summary>Rule-level axe-core summary/.test(w1a11y), 'axe rule table is in a closed details');
  assert(/<details class="engine-findings">\s*<summary>Rule-level Alfa summary/.test(w1a11y), 'Alfa rule table is in a closed details');
  // ACT rule/page overlap is shown separately from finding-level correlation evidence.
  assert(/ACT rule\/page group\(s\) overlap between engines/.test(w1a11y), 'consensus lists ACT rule/page overlaps');
  assert(/image-alt/.test(w1a11y) && /sia-r2/.test(w1a11y), 'both-engines table references the shared axe + Alfa rule ids');
  const reportBrowser = await chromium.launch({ headless: true });
  try {
    for (const settings of [
      { viewport: { width: 1280, height: 900 } },
      { viewport: { width: 390, height: 844 } },
      { viewport: { width: 1280, height: 900 }, forcedColors: 'active' },
    ]) {
      const reportContext = await reportBrowser.newContext({ javaScriptEnabled: false, ...settings });
      try {
        const reportPage = await reportContext.newPage();
        await reportPage.goto(pathToFileURL(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'accessible.html')).href);
        const disclosure = reportPage.locator('details.bug').first();
        const disclosureId = await disclosure.locator(':scope > summary').getAttribute('id');
        let reached = false;
        for (let attempt = 0; attempt < 250; attempt++) {
          await reportPage.keyboard.press('Tab');
          if (await reportPage.evaluate((id) => document.activeElement?.id === id, disclosureId)) {
            reached = true;
            break;
          }
        }
        assert(reached, 'finding disclosure is reachable by Tab without JavaScript');
        await reportPage.keyboard.press('Enter');
        assert(await disclosure.getAttribute('open') !== null, 'Enter opens the native finding disclosure without JavaScript');
        assert(await disclosure.getByText('Engine impact', { exact: true }).isVisible(), 'engine impact evidence is visible without JavaScript');
        assert(await disclosure.getByText('ACT mappings', { exact: true }).isVisible(), 'ACT evidence is visible without JavaScript');
        assert(await reportPage.getByText(/The number of fixes is unknown/).isVisible(), 'task-count uncertainty is visible without JavaScript');
        await reportPage.keyboard.press('Enter');
        assert(await disclosure.getAttribute('open') === null, 'Enter closes the native disclosure without JavaScript');
      } finally {
        await reportContext.close();
      }
    }

    // Finding Explorer: filters and the detail panel are progressive enhancement.
    const explorerContext = await reportBrowser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const explorerPage = await explorerContext.newPage();
      await explorerPage.goto(`http://127.0.0.1:${PORT}/docs/reports/localhost/2026-W23/explore.html`);
      await explorerPage.waitForSelector('#explorer-filters:not([hidden])');
      await explorerPage.waitForSelector('#explorer-results li a');
      assert(await explorerPage.locator('#explorer-results li a').count() > 0, 'explorer lists findings once JavaScript loads');
      assert(await explorerPage.locator('#explorer-detail').isHidden(), 'detail panel starts closed');
      await explorerPage.selectOption('#explorer-region', 'main|');
      assert(/Showing \d+ of \d+ finding/.test(await explorerPage.locator('#explorer-status').innerText()), 'region filter updates the live status');
      await explorerPage.selectOption('#explorer-widget', 'widget:dialog');
      assert(/Showing \d+ of \d+ finding/.test(await explorerPage.locator('#explorer-status').innerText()), 'widget filter updates the live status');
      await explorerPage.selectOption('#explorer-widget', '');
      const arrmValue = await explorerPage.locator('#explorer-arrm-role option').nth(1).getAttribute('value');
      assert(arrmValue, 'ARRM role filter has a mapped option');
      await explorerPage.selectOption('#explorer-arrm-role', arrmValue);
      assert(/Showing \d+ of \d+ finding/.test(await explorerPage.locator('#explorer-status').innerText()), 'ARRM role filter updates the live status');
      await explorerPage.selectOption('#explorer-arrm-role', '');
      // Keyboard-only: focus a result, open it with Enter, close with Enter.
      await explorerPage.fill('#explorer-query', 'image-alt');
      await explorerPage.locator('#explorer-results li a').first().focus();
      await explorerPage.keyboard.press('Enter');
      assert(await explorerPage.locator('#explorer-detail').isVisible(), 'Enter on a result opens the detail panel');
      assert(await explorerPage.locator('#explorer-detail a[href*="accessible.html#"]').count() > 0, 'detail panel links to the canonical report');
      assert(await explorerPage.locator('#explorer-detail .mcp-copy').count() === 1, 'detail panel offers an optional Playwright MCP prompt');
      assert(/#VS-/.test(explorerPage.url()), 'selecting a finding updates the URL fragment');
      assert(await explorerPage.locator('#explorer-highlight').count() === 1, 'the detail panel offers a live highlight');
      assert(await explorerPage.locator('#explorer-detail .detail-actions').count() === 1, 'primary actions are grouped at the top of the detail');
      assert(await explorerPage.locator('#explorer-impact').count() === 1, 'disability impact-group filter is present');
      assert(await explorerPage.locator('#explorer-detail .detail-lead').count() === 1, 'detail begins with a short finding summary');
      assert(await explorerPage.locator('#explorer-inspect-code').count() === 1, 'the detail panel offers a URL-free inspection code');
      assert(await explorerPage.evaluate(() => document.activeElement?.id === 'explorer-detail-title'), 'focus moves to the detail heading');
      assert(await explorerPage.locator('#explorer-download-test').isVisible(), 'a ready finding offers a Playwright test download');
      const [download] = await Promise.all([
        explorerPage.waitForEvent('download'),
        explorerPage.locator('#explorer-download-test').click(),
      ]);
      assert(/\.spec\.mjs$/.test(download.suggestedFilename()), 'the download is a .spec.mjs test');
      const generatedTest = fs.readFileSync(await download.path(), 'utf8');
      assert(/Generated by vital-core/.test(generatedTest) && /executeReproduction/.test(generatedTest), 'the downloaded file is the standalone reproduction script');
      assert(await explorerPage.locator('#explorer-download-review').isVisible(), 'a finding offers a manual review record');
      const [reviewDownload] = await Promise.all([
        explorerPage.waitForEvent('download'),
        explorerPage.locator('#explorer-download-review').click(),
      ]);
      assert(/\.manual-review\.json$/.test(reviewDownload.suggestedFilename()), 'the review record downloads as JSON');
      const reviewRecord = JSON.parse(fs.readFileSync(await reviewDownload.path(), 'utf8'));
      assert(reviewRecord.review.status === 'not_reviewed', 'the review record starts unreviewed');
      assert(reviewRecord.review.reviewer === null, 'no reviewer is invented');
      assert(reviewRecord.not_a_conformance_claim === true, 'the record is explicitly not a conformance claim');
      assert(reviewRecord.guidance.prompts.length > 0, 'the record carries finding-specific prompts');
      await explorerPage.locator('#explorer-close').focus();

      // Historical visual evidence: deep link to a finding with a screenshot.
      await explorerPage.goto(`http://127.0.0.1:${PORT}/docs/reports/localhost/2026-W23/explore.html#${shotBug.instance_id}`);
      await explorerPage.waitForSelector('#explorer-detail:not([hidden])');
      assert(await explorerPage.locator('.screenshot-figure img').count() === 1, 'screenshot shown for the finding');
      assert(await explorerPage.locator('#explorer-marker').count() === 1, 'affected element marker shown');
      assert(/Screenshot captured during the scan/.test(await explorerPage.locator('.screenshot-figure figcaption').innerText()), 'screenshot is labelled as historical');
      assert(await explorerPage.locator('#explorer-hide-annotations').isVisible(), 'annotations can be hidden');
      await explorerPage.locator('#explorer-hide-annotations').check();
      assert(await explorerPage.locator('#explorer-marker').isHidden(), 'hiding annotations removes the marker');
      await explorerPage.locator('#explorer-hide-annotations').uncheck();
      await explorerPage.locator('#explorer-close').focus();
      await explorerPage.keyboard.press('Enter');
      assert(await explorerPage.locator('#explorer-detail').isHidden(), 'Enter on close returns to the list');
      const explorerAxe = await runAxe(explorerPage);
      assert(Object.keys(explorerAxe.violations).length === 0, `explorer page has no automated axe violations (${Object.keys(explorerAxe.violations).join(', ')})`);
    } finally {
      await explorerContext.close();
    }
  } finally {
    await reportBrowser.close();
  }
  // Broken-links & errors are on their own errors.html sub-page.
  assert(/id="h-links"/.test(w1errors) && /Broken links/.test(w1errors), 'broken links section on errors sub-page');
  // Long URLs use the truncatable .url class (e.g. in errors table).
  assert(/class="url"/.test(w1errors), 'long URLs use the truncatable url class');
  // Readability sub-page + subnav.
  const readPage = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'findable.html');
  assert(fs.existsSync(readPage), 'standalone readability page written');
  const readHtml = fs.readFileSync(readPage, 'utf8');
  assert(/table class="sortable"/.test(readHtml), 'readability page has a sortable table');
  assert(/class="subnav"/.test(readHtml) && /class="subnav"/.test(w1report), 'cross-page subnav present on report + readability');
  assert(/Reading ease \(Flesch\)/.test(readHtml), 'readability page documents the metrics');
  const readabilityCsvPath = reportFile('2026-W23', 'readability.csv');
  assert(readabilityCsvPath, 'readability CSV written');
  const readCsv = fs.readFileSync(readabilityCsvPath, 'utf8');
  assert(readCsv.startsWith('url,words,reading_ease,grade,scored'), 'readability CSV has expected header');
  const spellingCsvPath = reportFile('2026-W23', 'spelling.csv');
  assert(spellingCsvPath, 'spelling CSV written');
  assert(/word,pages_affected,example_pages/.test(fs.readFileSync(spellingCsvPath, 'utf8')), 'spelling CSV has expected header');
  // Spelling JSON download + the readability page links it.
  const readHtmlFull = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'findable.html'), 'utf8');
  const spellingJsonPath = reportFile('2026-W23', 'spelling.json');
  assert(spellingJsonPath, 'spelling JSON written');
  assert(readHtmlFull.includes(`href="${path.basename(spellingJsonPath)}"`) && readHtmlFull.includes(`href="${path.basename(spellingCsvPath)}"`), 'readability page links spelling CSV + JSON');
  // Tech downloads + concise coverage + example pages.
  const techHtmlFull = fs.readFileSync(path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'tech.html'), 'utf8');
  const techCsvPath = reportFile('2026-W23', 'tech.csv');
  const techJsonPath = reportFile('2026-W23', 'tech.json');
  assert(techCsvPath, 'tech CSV written');
  assert(techJsonPath, 'tech JSON written');
  assert(/technology,category,all_categories,confidence/.test(fs.readFileSync(techCsvPath, 'utf8')), 'tech CSV has expected header');
  assert(techHtmlFull.includes(`href="${path.basename(techCsvPath)}"`) && techHtmlFull.includes(`href="${path.basename(techJsonPath)}"`), 'tech page links CSV + JSON');
  assert(/of \d+\)/.test(techHtmlFull), 'tech page shows concise "N of M" coverage');
  assert(/example page\(s\)/.test(techHtmlFull), 'tech page lists example pages per technology');
  // Images sub-page + CSV.
  const imagesPage = path.join(SANDBOX, 'docs', 'reports', 'localhost', '2026-W23', 'images.html');
  assert(fs.existsSync(imagesPage), 'images.html sub-page written');
  const imagesHtml = fs.readFileSync(imagesPage, 'utf8');
  assert(/id="h-images-detail"/.test(imagesHtml), 'images page has detail section');
  assert(/href="images.html">Images/.test(w1report), 'subnav links to images page');
  const imagesCsvPath = reportFile('2026-W23', 'images.csv');
  assert(imagesCsvPath, 'images CSV written');
  const imagesCsvContent = fs.readFileSync(imagesCsvPath, 'utf8');
  assert(imagesCsvContent.startsWith('page_url,src,alt,alt_verdict,alt_reason,has_alt,is_decorative,is_missing_alt'), 'images CSV has expected header');
  // Deduplication: /pixel.png is on every page, so it collapses to one unique
  // image with an occurrence count and a filesize; the engine classifies its
  // alt text and the page shows the alt-text quality section + JSON download.
  assert(/Occurrences/.test(imagesHtml) && /Unique images/.test(imagesHtml), 'images page shows dedup occurrences + unique count');
  assert(/id="h-images-quality"/.test(imagesHtml), 'images page has alt-text quality section');
  const imagesJsonPath = reportFile('2026-W23', 'images.json');
  assert(imagesJsonPath, 'images JSON written');
  const imagesJson = JSON.parse(fs.readFileSync(imagesJsonPath, 'utf8'));
  const pixel = imagesJson.images.find((i) => /pixel\.png$/.test(i.src));
  assert(pixel && pixel.occurrences > 1, 'reused image deduplicated with occurrence count > 1');
  assert('altVerdict' in pixel, 'unique image carries an alt-text verdict');
  // CSV per-occurrence includes the alt verdict (GOOD for "A test pixel").
  assert(/,GOOD,/.test(imagesCsvContent) || /,MISSING,/.test(imagesCsvContent), 'images CSV rows include alt verdict');

  const fixtureBrowser = await chromium.launch({ headless: true });
  try {
    const consentPage = await fixtureBrowser.newPage();
    await consentPage.goto(pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'walsall-consent.html')).href);
    const consentAxe = await runAxe(consentPage);
    const consentAlfa = await runAlfa(consentPage);
    await attachElementEvidence(consentPage, consentAxe);
    assert(!!consentAxe.violations.list, 'consent list fixture triggers axe list evidence');
    assert(!!consentAxe.violations['aria-required-parent'], 'orphan list item triggers axe parent evidence');
    assert(!!consentAxe.violations['color-contrast'], 'low contrast consent text triggers axe contrast evidence');
    assert(!!consentAlfa.failed['sia-r68'], 'consent list fixture triggers Alfa required-owned-element evidence');
    assert(!!consentAlfa.failed['sia-r42'], 'orphan list item triggers Alfa required-context evidence');
    assert(!!consentAlfa.failed['sia-r69'], 'consent text triggers Alfa contrast evidence');
    assert(!!consentAxe.violations['button-name'] && !!consentAlfa.failed['sia-r8'], 'unnamed consent switch is observed independently by both engines');

    const consentSwitch = consentAxe.violations['button-name']?.examples?.[0];
    assert(consentSwitch?.element?.available === true, 'button-name example resolves to a live element');
    assert(consentSwitch.element.selector_matches >= 1, 'selector match count is recorded at capture time');
    assert(consentSwitch.element.tag === 'button', 'element tag is recorded');
    assert(consentSwitch.semantic_context?.nearest_region?.role === 'main', 'consent dialog sits inside main');
    assert(consentSwitch.semantic_context?.in_dialog === true, 'the switch is inside the dialog widget');
    assert(consentAxe.context?.viewport?.width > 0, 'the render context is captured');
    assert(consentAlfa.element_evidence?.status === 'unavailable', 'Alfa element evidence is explicitly unavailable');

    const observedUrl = 'https://walsall.example.test/consent';
    const axeRules = Object.fromEntries(Object.entries(consentAxe.violations).map(([ruleId, rule]) => [ruleId, {
      ...rule,
      pages: 1,
      instances: rule.examples.map((example) => ({ url: observedUrl, target: example.target, html: example.html, element: example.element, semantic_context: example.semantic_context, browser_context: consentAxe.context })),
      affectedPages: [{ url: observedUrl, instances: rule.count }],
    }]));
    const alfaRules = Object.fromEntries(Object.entries(consentAlfa.failed).map(([ruleId, rule]) => [ruleId, {
      ...rule,
      pages: 1,
      instances: rule.examples.map((example) => ({ url: observedUrl, target: example.target })),
      affectedPages: [{ url: observedUrl, instances: rule.count }],
    }]));
    const consentReports = buildBugReports({ domain: 'walsall.example.test', key: 'walsall.example.test' }, {
      domain: 'walsall.example.test', pagesScanned: 1,
      axe: { version: consentAxe.version, context: consentAxe.context, rules: axeRules },
      alfa: { version: consentAlfa.version, rules: alfaRules },
    });
    const consentButton = consentReports.find((report) => report.rule_id === 'button-name');
    assert(/qc-cmp2-toggle/.test(consentButton.selector ?? ''), 'the report carries the captured selector');
    assert(consentButton.element?.tag === 'button', 'the report carries element identity');
    assert(consentButton.element?.selector_matches >= 1, 'the report carries the match count');
    assert(consentButton.semantic_context?.nearest_region?.role === 'main', 'the report carries the semantic region');
    assert(consentButton.semantic_context?.in_dialog === true, 'the report records the containing dialog');
    assert(consentButton.evidence?.element_identity === 'captured', 'evidence completeness says captured');
    assert(consentButton.browser_context?.viewport?.width === 1280, 'the report carries the render context');
    const consentAlfaReport = consentReports.find((report) => report.rule_id === 'sia-r8');
    assert(consentAlfaReport.element === null, 'Alfa element identity stays unavailable rather than guessed');
    assert(consentAlfaReport.evidence?.element_identity === 'unavailable', 'Alfa evidence completeness is explicit');
    const related = (ruleId, peerRuleId) => consentReports.find((report) => report.rule_id === ruleId)?.cross_engine_correlations?.find((correlation) =>
      consentReports.find((candidate) => candidate.instance_id === correlation.peer_instance_id)?.rule_id === peerRuleId
    );
    assert(related('aria-required-parent', 'sia-r42')?.status === 'confirmed_duplicate', 'same button observations share an ACT Rule and complete fixture evidence');
    const listCorrelation = related('list', 'sia-r68');
    assert(listCorrelation?.status === 'related', `same-element list observations without shared ACT mapping stay related: ${JSON.stringify(listCorrelation)}`);
    assert(related('color-contrast', 'sia-r69')?.status === 'uncertain', 'text target overlap and missing ACT mapping remain uncertain');
    assert(related('button-name', 'sia-r8')?.status === 'related', 'same switch with different ACT tests is not a duplicate');

    const honeypotPage = await fixtureBrowser.newPage();
    await honeypotPage.goto(pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'honeypot-applicability.html')).href);
    const honeypotDom = await honeypotPage.evaluate(() => ({
      wrapperRole: document.querySelector('#honeypot-wrapper').getAttribute('role'),
      hiddenDisplay: getComputedStyle(document.querySelector('#honeypot-display-none')).display,
      hiddenType: document.querySelector('#honeypot-type-hidden').type,
      clippedRect: (() => { const element = document.querySelector('#honeypot-clipped'); const r = element.getBoundingClientRect(); return { width: r.width, height: r.height, clipPath: getComputedStyle(element).clipPath }; })(),
      clippedTabIndex: document.querySelector('#honeypot-clipped').tabIndex,
    }));
    assert(honeypotDom.wrapperRole === null, 'the Honeypot wrapper retains the implicit generic role');
    assert(honeypotDom.hiddenDisplay === 'none', 'display:none is recorded on the honeypot input');
    assert(honeypotDom.hiddenType === 'hidden', 'type=hidden is recorded on the hidden input');
    assert(honeypotDom.clippedRect.width > 0 && honeypotDom.clippedRect.clipPath === 'inset(50%)', 'clipped visual hiding does not remove a focusable control');
    assert(honeypotDom.clippedTabIndex === 0, 'the clipped control remains programmatically focusable');
    await honeypotPage.locator('#tab-before').focus();
    await honeypotPage.keyboard.press('Tab');
    assert(await honeypotPage.evaluate(() => document.activeElement.id === 'honeypot-clipped'), 'display:none and type=hidden controls are skipped by keyboard focus');
    const wrapperSnapshot = await honeypotPage.locator('#honeypot-wrapper').ariaSnapshot();
    assert(wrapperSnapshot.includes('Leave this field blank'), 'the wrapper label is represented in the accessibility tree');

    const honeypotAxe = await runAxe(honeypotPage);
    const prohibited = honeypotAxe.violations['aria-prohibited-attr'];
    const disallowed = honeypotAxe.violations['aria-allowed-attr'];
    assert(!!prohibited && prohibited.examples.some((example) => example.target.includes('#prohibited-name')), 'generic role naming is reported as aria-prohibited-attr');
    assert(!!disallowed && disallowed.examples.some((example) => example.target.includes('#prohibited-visible')), 'visible generic state is reported as aria-allowed-attr');
    assert(!disallowed.examples.some((example) => example.target.includes('#prohibited-hidden')), 'display:none target is excluded from axe results');

    const documentHandle = await honeypotPage.evaluateHandle(() => document);
    try {
      const alfaPage = await AlfaPlaywright.toPage(documentHandle);
      const audit = await Audit.run(alfaPage);
      const ruleUrl = [...audit.outcomes.keys()].find((url) => url.endsWith('/sia-r18'));
      assert(!!ruleUrl, 'Alfa report includes the mapped ACT prohibited-property rule');
      const actResults = [...audit.outcomes.get(ruleUrl)].flatMap((outcome) => outcome.toJSON());
      const actOutcomes = actResults.map((result) => result.outcome);
      assert(actOutcomes.includes('failed'), `in-tree generic misuse has a failed ACT outcome: ${JSON.stringify(actOutcomes)}`);
      assert(actOutcomes.includes('passed'), 'permitted state on a supported role has a passed ACT outcome');
      assert(!actResults.some((result) => result.target?.name === 'aria-checked' && result.target.value === 'mixed'), 'hidden controls are excluded from ACT test targets rather than reported as inapplicable outcomes');
    } finally {
      await documentHandle.dispose().catch(() => {});
    }
  } finally {
    await fixtureBrowser.close();
  }

  const comment = run('src/issue-comment.js', [], '2026-W24');
  assert(comment.startsWith('<!-- vital:weekly-report week=2026-W24 -->'), 'weekly comment carries its stable week marker');
  assert(comment.includes('## Weekly report: 2026-W24'), 'weekly report heading names the reporting week');
  assert(comment.includes('| localhost | 2026-W24 | 2026-W23 |'), 'weekly report table names its scan and comparison weeks');
  assert(comment.includes('### Significant changes') && comment.includes('### Coverage') && comment.includes('### Engine versions'), 'weekly report leads with changes, coverage and versions');
  assert(comment.includes('### Recommended manual verification') && comment.includes('### Detailed evidence'), 'weekly report includes verification steps and evidence links');
  assert(comment.includes('/reports/localhost/2026-W24/index.html'), 'weekly report links the full HTML report');

  // --- Unlisted: the same site, set to `unlisted: true`, keeps its data and
  // its report pages but drops out of everything that lists sites.
  const cfgPath = path.join(SANDBOX, 'config', 'targets.yml');
  fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace('  - domain: localhost\n', '  - domain: localhost\n    unlisted: true\n'));
  const dataDir = path.join(SANDBOX, 'data');
  const snapshotData = () => Object.fromEntries(
    fs.readdirSync(dataDir, { recursive: true })
      .filter((f) => fs.statSync(path.join(dataDir, f)).isFile())
      .map((f) => [f, fs.readFileSync(path.join(dataDir, f), 'utf8')]),
  );
  const dataBefore = snapshotData();
  fs.rmSync(path.join(SANDBOX, 'docs'), { recursive: true, force: true }); // CI builds docs/ from nothing
  run('src/aggregate.js', [], '2026-W24');
  const docs = (...p) => path.join(SANDBOX, 'docs', ...p);
  const read = (...p) => fs.readFileSync(docs(...p), 'utf8');
  const dataAfter = snapshotData();
  const dataChanged = [...new Set([...Object.keys(dataBefore), ...Object.keys(dataAfter)])].filter((f) => dataBefore[f] !== dataAfter[f]);
  assert(dataChanged.length === 0, `unlisted: data/ (summaries, findings history) is identical to the listed run${dataChanged.length ? ` (changed: ${dataChanged.join(', ')})` : ''}`);
  const unlistedReport = read('reports', 'localhost', '2026-W24', 'index.html');
  assert(/<meta name="robots" content="noindex">/.test(unlistedReport), 'unlisted: the report is still built at the same URL, marked noindex');
  assert(/<meta name="robots" content="noindex">/.test(read('reports', 'localhost', '2026-W24', 'accessible.html')), 'unlisted: its sub-pages are marked noindex too');
  assert(fs.existsSync(docs('api', 'v1', 'localhost', 'snapshot.json')) && fs.existsSync(docs('api', 'v1', 'localhost', '2026-W24', 'findings.json')), 'unlisted: the JSON its own pages link to is still written');
  assert(!read('index.html').includes('reports/localhost/'), 'unlisted: the dashboard does not link to it');
  assert(!JSON.parse(read('api', 'v1', 'index.json')).domains.some((d) => d.key === 'localhost'), 'unlisted: the API index does not list it');
  assert(!JSON.parse(read('api', 'v1', 'archives', 'index.json')).domains.some((d) => d.domain === 'localhost') && fs.existsSync(docs('api', 'v1', 'localhost', 'archives.json')), 'unlisted: the archive index leaves it out; its own archives.json stays');
  assert(!read('llms.txt').includes('localhost') && !read('api', 'catalog.json').includes('localhost'), 'unlisted: llms.txt and the API catalog do not mention it');
  assert(!fs.existsSync(docs('api', 'v1', 'localhost', 'url-index.json')) && (!fs.existsSync(docs('url-lookup.html')) || !read('url-lookup.html').includes('localhost')), 'unlisted: the URL lookup does not offer it');
  assert(!run('src/issue-comment.js', [], '2026-W24').includes('| localhost |'), 'unlisted: the weekly issue comment leaves it out');

  // --- Opt-in EARL 1.0 JSON-LD export (issue #401) is off unless a target asks.
  assert(!fs.existsSync(docs('reports', 'localhost', '2026-W24', 'earl.jsonld')), 'earl off: no earl.jsonld is written');
  assert(!read('reports', 'localhost', '2026-W24', 'accessible.html').includes('Download EARL 1.0 JSON-LD'), 'earl off: the report does not link an export');
  const dataBeforeEarl = snapshotData();
  fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace('  - domain: localhost\n', '  - domain: localhost\n    earl_export: true\n'));
  run('src/aggregate.js', [], '2026-W24');
  const earlReportDir = docs('reports', 'localhost', '2026-W24');
  assert(fs.existsSync(path.join(earlReportDir, 'earl.jsonld')) && fs.existsSync(path.join(earlReportDir, 'earl-coverage.json')), 'earl on: earl.jsonld and earl-coverage.json are written beside the report');
  const earlCoverage = JSON.parse(fs.readFileSync(path.join(earlReportDir, 'earl-coverage.json'), 'utf8'));
  assert(earlCoverage.schemaVersion === 'vital-core-earl-coverage/1' && earlCoverage.counts.assertions > 0, `earl on: coverage describes a week with explicit assertions (${earlCoverage.counts.assertions})`);
  assert(earlCoverage.reconciliation.countsReconcile === true, 'earl on: per-engine native counts reconcile with assertions, caps and aggregate-only counts');
  const storedSummary = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'data', 'localhost', '2026-W24', 'summary.json'), 'utf8'));
  assert(earlCoverage.source.summaryGeneratedAt === storedSummary.generatedAt, 'earl on: summaryGeneratedAt names the stored summary artifact');
  const earlReport = fs.readFileSync(path.join(earlReportDir, 'accessible.html'), 'utf8');
  assert(/href="earl\.jsonld"/.test(earlReport) && /href="earl-coverage\.json"/.test(earlReport), 'earl on: the accessibility report has static download links (no JavaScript needed)');
  assert(/EARL 1\.0 JSON-LD evidence export/.test(earlReport) && /not a conformance claim/.test(earlReport), 'earl on: the link is labelled as an exchange export, not a conformance claim');
  const earlGraph = JSON.parse(fs.readFileSync(path.join(earlReportDir, 'earl.jsonld'), 'utf8'));
  assert(earlGraph['@context'].earl === 'http://www.w3.org/ns/earl#' && earlGraph['@graph'].some((node) => node['@type'] === 'earl:Assertion'), 'earl on: JSON-LD uses the official EARL vocabulary and carries assertions');
  const dataAfterEarl = snapshotData();
  assert(JSON.stringify(dataAfterEarl) === JSON.stringify(dataBeforeEarl), 'earl on: data/ (summaries, page records, findings history) is byte-identical to the export-off run');

  console.log('\nAll end-to-end checks passed.');
} finally {
  server.kill();
}
