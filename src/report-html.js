import fs from 'node:fs';
import path from 'node:path';
import { scoreFor, trajectory } from './lib/score.js';
import { repoBlobBase } from './lib/repo-links.js';
import { LH_METRIC_AUDITS } from './engines/lighthouse.js';
import { summarizeCoverage } from './lib/coverage.js';
import { rankBugs, fleetWorstOffenders, mergeFleetPatterns, rankFleetPatterns, tierOf, isRequiredFinding } from './lib/priority.js';
import { prioritizeAccessibilityBugs } from './lib/accessibility-priority.js';
import { performanceImpact } from './lib/perf-impact.js';
import { mergeFleet, rankFleetAssociations, rankAssociations, onNearlyEveryPage } from './lib/tech-findings.js';
import { buildLineManifest, buildMultiLineManifest } from './lib/paracharts.js';
import { rulePlainLabel } from './lib/rule-label.js';
import { buildFindingReporting, sanitizeBugEvidence, sanitizeEvidence } from './lib/finding-reporting.js';
import { scopeViewsFor } from './lib/shared-components.js';
import { findingRegionLabel, findingComponentLabel, findingWidgetLabel, findingRegionKey, findingComponentKey, findingWidgetKey, findingImpactKeys, findingArrmRoles, filterFindings, filterOptions } from './lib/finding-filter.js';
import { reproductionPlan, executeReproduction, playwrightTestFor, isReplayableSelector, REPRODUCTION_EXIT_CODES } from './lib/reproduction.js';
import { manualValidationFor, manualReviewRecord, MANUAL_REVIEW_STATUSES } from './lib/manual-validation.js';
import { markerGeometry } from './lib/screenshots.js';
import { INSPECT_VERSION, inspectBookmarklet, inspectCodeFor, inspectUnavailableReason, inspectUnavailableText, inspectUrlFor } from './lib/live-inspect.js';
import { textFragmentUrl } from './lib/text-fragment.js';
import { mcpInvestigationPrompt } from './lib/mcp-investigation.js';
import { redactUrl } from './lib/api-redact.js';
import { t, nf, getLocale, setLocale } from './lib/i18n.js';
import { FAVICON_FILENAME, FAVICON_PNG_FILENAME, FAVICON_SVG } from './lib/brand.js';

export { setLocale };

/**
 * Report design constraints, in priority order:
 *  1. ACCESSIBILITY.md: semantic structure, visible focus, no
 *     color-only meaning, real tables with captions and scope,
 *     keyboard-complete, dark mode honored.
 *  2. SUSTAINABILITY.md: no JavaScript, no web fonts, one small shared
 *     stylesheet, sparklines as inline SVG marked decorative with the
 *     same data available in tables. A report about page weight should
 *     not be heavy.
 *  3. Then aesthetics: a quiet civic ledger.
 */

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const kb = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' ' + t('MB') : Math.round(b / 1024) + ' ' + t('KB'));

/**
 * Compile one exclusion pattern into a matcher (url) => boolean. A pattern
 * wrapped in slashes — `/\.aspx$/i` — is a regular expression (optional trailing
 * flags); anything else is a case-insensitive substring. An unparseable regex
 * falls back to a case-insensitive substring on the raw text (slashes included),
 * so a typo can't silently match nothing. Mirrors compilePattern() in
 * src/lib/urls.js so the config `url_exclude_patterns` baseline and the viewer
 * list (issue #209) share one matching semantics.
 */
function compileExclusionPattern(pattern) {
  const str = String(pattern);
  const m = /^\/(.+)\/([a-z]*)$/i.exec(str);
  if (m) {
    try {
      const re = new RegExp(m[1], m[2]);
      return (url) => re.test(String(url));
    } catch {
      // fall through to substring
    }
  }
  const needle = str.toLowerCase();
  return (url) => String(url).toLowerCase().includes(needle);
}

/** Compile a list of exclusion patterns once into matchers. */
function compileExclusionPatterns(patterns) {
  return (patterns ?? []).map(compileExclusionPattern);
}

/**
 * Check if a URL matches any of the exclusion patterns. Each pattern is a
 * case-insensitive substring or a /regex/ (see compileExclusionPattern).
 */
export function matchesExclusionPattern(url, patterns) {
  if (!patterns || patterns.length === 0) return false;
  return compileExclusionPatterns(patterns).some((m) => m(url));
}

/**
 * Filter bugs based on URL exclusion patterns. Removes affected pages that match
 * the patterns. If all affected pages are excluded, the bug is removed entirely.
 * Recalculates frequency counts based on the filtered pages.
 */
export function filterBugsByExclusion(bugs, patterns) {
  if (!patterns || patterns.length === 0 || !bugs || bugs.length === 0) return bugs;
  const matchers = compileExclusionPatterns(patterns);
  const excluded = (u) => matchers.some((m) => m(u));
  return bugs
    .map((b) => {
      const filtered = { ...b };
      const excluded_pages = (b.affected_pages ?? []).filter((u) => excluded(u));
      const remaining_pages = (b.affected_pages ?? []).filter((u) => !excluded(u));
      if (remaining_pages.length === 0) return null; // Bug fully excluded
      if (excluded_pages.length === 0) return b; // No exclusion needed
      // Some pages excluded: filter the affected_pages list and update counts
      filtered.affected_pages = remaining_pages;
      // Adjust the frequency counts proportionally
      if (filtered.frequency) {
        const oldCount = b.affected_pages?.length ?? 0;
        const newCount = remaining_pages.length;
        if (oldCount > 0) {
          const ratio = newCount / oldCount;
          filtered.frequency = { ...b.frequency };
          filtered.frequency.pages_affected = newCount;
          if (filtered.frequency.instances) {
            filtered.frequency.instances = Math.round(filtered.frequency.instances * ratio);
          }
        }
      }
      return filtered;
    })
    .filter(Boolean);
}

/**
 * Format exclusion patterns for display in a banner.
 */
function formatExclusionBanner(patterns) {
  if (!patterns || patterns.length === 0) return '';
  const formatted = patterns.map((p) => `<code>${esc(p)}</code>`).join(', ');
  return `<div class="exclusion-banner" role="status" aria-label="URL exclusion filter active"><p><strong>⊘ Excluding URLs matching:</strong> ${formatted}. <a href="?">View all pages</a></p></div>`;
}

// Report-wide display preference for the sustainability figure, set once
// by aggregate via setSustainabilityMetric(). 'co2' or 'energy'.
let SUSTAINABILITY_METRIC = 'co2';
export function setSustainabilityMetric(metric) {
  SUSTAINABILITY_METRIC = metric === 'energy' ? 'energy' : 'co2';
}

// Set once by aggregate via setInteractiveCharts() (config interactive_charts,
// default false). Off: no manifests, no loader, no 2.8 MB runtime in docs/.
let INTERACTIVE_CHARTS = false;
export function setInteractiveCharts(on) {
  INTERACTIVE_CHARTS = on === true;
}
const parachartAttr = (manifest) => (INTERACTIVE_CHARTS ? ` data-parachart="${esc(JSON.stringify(manifest))}"` : '');

// Which languages this report set is built in, and which one owns the canonical
// (unsuffixed) file paths. Set per render pass by aggregate, alongside setLocale.
// The default language writes <page>.html; every other writes <page>-<loc>.html.
let REPORT_LANGUAGES = ['en'];
let REPORT_DEFAULT_LOCALE = 'en';
// Whether to render the visible header language switcher. The `?lang=` /
// localStorage runtime selection and the per-language builds are independent of
// this, so a deployment can make every language reachable by URL while keeping
// the default pages visually unchanged (no switcher chip).
let SHOW_LANGUAGE_SWITCHER = true;
export function setReportLanguages(languages, defaultLocale, showSwitcher = true) {
  REPORT_LANGUAGES = Array.isArray(languages) && languages.length ? languages : ['en'];
  REPORT_DEFAULT_LOCALE = defaultLocale || REPORT_LANGUAGES[0];
  SHOW_LANGUAGE_SWITCHER = showSwitcher !== false;
}
/** '' for the default language, '-<loc>' otherwise. Drives sibling filenames. */
export function localeSuffix(loc = getLocale()) {
  return loc === REPORT_DEFAULT_LOCALE ? '' : `-${loc}`;
}
/** Native language names for the switcher (endonyms). */
const LANGUAGE_ENDONYMS = { en: 'English', fr: 'Français', ja: '日本語', nl: 'Nederlands' };
/**
 * Header language switcher: links the current page to its sibling in each
 * configured language. Pure links (no JS), so it works in the no-JS baseline.
 * `page` is the unsuffixed basename, e.g. 'accessibility' or 'index'. Renders
 * nothing when only one language is configured or when the switcher is hidden
 * by config (languages still reachable via ?lang= / localStorage).
 */
function languageSwitcher(page) {
  if (!page || REPORT_LANGUAGES.length < 2) return '';
  const cur = getLocale();
  if (!SHOW_LANGUAGE_SWITCHER && cur === REPORT_DEFAULT_LOCALE) return '';
  const items = REPORT_LANGUAGES.map((loc) => {
    const label = LANGUAGE_ENDONYMS[loc] ?? loc;
    if (loc === cur) return `<li><span aria-current="true" class="lang-current">${esc(label)}</span></li>`;
    const href = `${page}${localeSuffix(loc)}.html`;
    return `<li><a href="${esc(href)}" lang="${esc(loc)}" hreflang="${esc(loc)}">${esc(label)}</a></li>`;
  }).join('');
  return `<nav class="lang-switch" aria-label="${esc(t('Language'))}"><ul>${items}</ul></nav>`;
}
/**
 * Runtime language selection for the static per-language pages, emitted in
 * <head> only when more than one language is configured (so an English-only
 * build ships zero language JS). Two parts:
 *  - <link rel="alternate" hreflang> for each language (+ x-default) for SEO.
 *  - A pre-paint script (mirrors the theme pre-paint script) that picks the
 *    language from `?lang=` or localStorage['vital-lang'] and redirects to the
 *    sibling file. `?lang=` works from any page and is persisted; a stored
 *    preference only redirects away from the DEFAULT-language (canonical) pages,
 *    so an explicitly-shared `-<loc>.html` URL is always honoured. A click
 *    handler on the switcher persists the chosen language. No-JS users keep the
 *    plain switcher links.
 */
function languageRuntime(page) {
  if (!page || REPORT_LANGUAGES.length < 2) return '';
  const fileFor = (loc) => `${page}${localeSuffix(loc)}.html`;
  const alternates = REPORT_LANGUAGES
    .map((loc) => `<link rel="alternate" hreflang="${esc(loc)}" href="${esc(fileFor(loc))}">`)
    .join('\n') + `\n<link rel="alternate" hreflang="x-default" href="${esc(fileFor(REPORT_DEFAULT_LOCALE))}">`;
  const cfg = { langs: REPORT_LANGUAGES, def: REPORT_DEFAULT_LOCALE, cur: getLocale(), page };
  const script = `<script>
(function () {
  var C = ${JSON.stringify(cfg)};
  function fileFor(loc) { return C.page + (loc === C.def ? '' : '-' + loc) + '.html'; }
  try {
    var qs = new URLSearchParams(location.search).get('lang');
    var want = null;
    if (qs && C.langs.indexOf(qs) !== -1) {
      want = qs;
      try { localStorage.setItem('vital-lang', qs); } catch (e) {}
    } else if (!qs && C.cur === C.def) {
      var stored = null;
      try { stored = localStorage.getItem('vital-lang'); } catch (e) {}
      if (stored && C.langs.indexOf(stored) !== -1) want = stored;
    }
    if (want && want !== C.cur) { location.replace(fileFor(want) + location.hash); return; }
  } catch (e) {}
  document.addEventListener('DOMContentLoaded', function () {
    var sw = document.querySelector('.lang-switch');
    if (!sw) return;
    sw.addEventListener('click', function (ev) {
      var a = ev.target.closest && ev.target.closest('a[hreflang]');
      if (a) { try { localStorage.setItem('vital-lang', a.getAttribute('hreflang')); } catch (e) {} }
    });
  });
})();
<\/script>`;
  return alternates + '\n' + script;
}
/** The headline sustainability stat for a page, per the configured metric. */
function sustainabilityHeadline(s) {
  if (!s) return null;
  return SUSTAINABILITY_METRIC === 'energy'
    ? { label: t('Estimated energy per page (mean)'), value: `${s.meanEnergyWh ?? t('n/a')} ${t('Wh')}` }
    : { label: t('Estimated CO₂ per page (mean)'), value: `${s.meanCo2g} ${t('g')}` };
}
const fmtScore = (s) => (s == null ? 'n/a' : `${s}/100`);
const fmtMedian = (n) => (n == null ? 'n/a' : String(n));
// Formats an accessibility score for compact table cells (archive, leaderboard).
// fmt mirrors targets.yml display.score_format: 'letter' | 'percent' | 'both' | 'none'.
const fmtA11yGrade = (sc, fmt = 'both') => {
  if (!sc || fmt === 'none') return 'n/a';
  const g = fmt !== 'percent' ? `<span class="grade grade-${esc(sc.grade)}">${esc(sc.grade)}</span>` : '';
  const n = fmt !== 'letter' ? String(sc.score) : '';
  return [g, n].filter(Boolean).join(' ');
};
/**
 * Affected-page display for a bug: list URLs inline when there are 25 or
 * fewer (more useful than a CSV link for a handful); above that, list the
 * first 25 then link the full CSV. Used in the detailed bug blocks (not
 * the compact "fix first" table, which stays a single count + CSV link).
 */
function affectedPagesBlock(b) {
  const total = b.frequency.pages_affected;
  const urls = [...new Set(b.affected_pages ?? [])];
  const li = (u) => {
    let label = u;
    try { const parsed = new URL(u); label = parsed.pathname + parsed.search; } catch { /* keep raw */ }
    return `<li><a href="${esc(u)}">${esc(label)}</a></li>`;
  };
  // data-complete=1 marks that the DOM carries the finding's full affected-page
  // list. The viewer exclusion filter (issue #209) only hides a whole finding
  // when it can prove every page is excluded, which needs the complete list;
  // for truncated lists it filters the shown sample but never hides the finding.
  if (total <= 25 && urls.length >= total) {
    return `<ul class="affected" data-complete="1">${urls.map(li).join('')}</ul>`;
  }
  const more = b.affected_pages_csv
    ? `<a href="${esc(b.affected_pages_csv)}">${t('all @total pages (CSV)', { '@total': total })}</a>`
    : t('@total pages total', { '@total': total });
  return `<ul class="affected" data-complete="0">${urls.slice(0, 25).map(li).join('')}</ul><p>${t('…and more — @more.', { '@more': more })}</p>`;
}
/** Render the pages that link to a broken URL, capped with a "+N more". */
function linkedFrom(sources) {
  const list = Array.isArray(sources) ? sources : sources ? [sources] : [];
  if (list.length === 0) return t('n/a');
  const shown = list.slice(0, 3).map((u) => {
    let label = u;
    try { label = new URL(u).pathname || u; } catch { /* keep raw */ }
    return `<a href="${esc(u)}">${esc(label)}</a>`;
  });
  const more = list.length > 3 ? t(' +@n more', { '@n': list.length - 3 }) : '';
  return shown.join('<br>') + more;
}

/**
 * Section heading with a shareable anchor link. The "#" reveals on
 * hover/focus, links to the section, and is marked aria-hidden + given a
 * data-attribute so it isn't read by screen readers or copied with the
 * heading text (the CSS uses ::before so the glyph isn't in the DOM text).
 */
function heading(id, text, level = 2) {
  return `<h${level} id="${esc(id)}"><a class="anchor" href="#${esc(id)}" aria-label="${esc(t('Link to this section'))}"></a>${esc(text)}</h${level}>`;
}

/** " Download: CSV · JSON." from optional relative hrefs; '' if none. */
function downloadLinks(csvHref, jsonHref) {
  const parts = [
    csvHref ? `<a href="${esc(csvHref)}">CSV</a>` : '',
    jsonHref ? `<a href="${esc(jsonHref)}">JSON</a>` : '',
  ].filter(Boolean);
  return parts.length ? ` ${t('Download:')} ${parts.join(' · ')}.` : '';
}

/** A long URL: shown truncated (CSS ellipsis) with the full URL on
 * hover/focus (title) and still fully selectable/copyable. */
function urlCell(url) {
  return `<a class="url" href="${esc(url)}" title="${esc(url)}">${esc(url)}</a>`;
}

/**
 * Canonical output basename for each report page, keyed by the page's stable
 * `active` key. Filenames are outcome-aligned; the keys never change, so every
 * render function's `subnav('<key>')` call and every cross-link route through
 * one map. A rename is a single edit here, plus a redirect stub at the old
 * basename (PAGE_REDIRECTS) so existing deep links keep working.
 */
const PAGES = {
  overview: 'index',
  accessibility: 'accessible',
  images: 'images',
  pdfs: 'pdfs',
  lighthouse: 'fast',
  readability: 'findable',
  standards: 'standards',
  security: 'security',
  'third-party': 'third-parties',
  errors: 'errors',
  tech: 'tech',
  'tech-findings': 'tech-findings',
  explorer: 'explore',
  history: 'history',
  archive: 'archive',
  evidence: 'evidence',
};

/** Old basename → new basename, for the renamed pages only (redirect stubs). */
export const PAGE_REDIRECTS = {
  accessibility: 'accessible',
  lighthouse: 'fast',
  readability: 'findable',
  'third-party': 'third-parties',
};

/**
 * Relative href to a report page in the same week directory, locale-suffixed for
 * the active locale (so a French page links to its French sibling). `anchor` is
 * an optional fragment (without '#').
 */
function pageHref(key, anchor = '') {
  return `${PAGES[key]}${localeSuffix()}.html${anchor ? `#${anchor}` : ''}`;
}

/**
 * Sub-page navigation shared by every page in a domain's weekly report, grouped
 * by the visitor's outcome question (Accessible? · Fast? · Findable? ·
 * Trustworthy? · Sustainable?). `active` is the current page key. The nav is
 * FIXED — every criterion is always listed, in the same order, on every page —
 * and every sub-page is always written (with a "no data this week" empty state),
 * so no link 404s. Pure links, works with no JS.
 */
const SUBNAV_GROUPS = [
  { label: null, items: [['overview', 'Overview']] },
  { label: 'Accessible?', items: [['accessibility', 'Accessibility'], ['explorer', 'Findings explorer'], ['images', 'Images'], ['pdfs', 'PDFs']] },
  { label: 'Fast?', items: [['lighthouse', 'Lighthouse']] },
  { label: 'Findable?', items: [['readability', 'Readability'], ['standards', 'Standards']] },
  { label: 'Trustworthy?', items: [['security', 'Security'], ['third-party', 'Third parties'], ['errors', 'Errors']] },
  { label: 'Sustainable?', items: [['tech', 'Tech stack'], ['tech-findings', 'Tech ↔ issues']] },
  { label: null, items: [['history', 'History & Trends'], ['archive', 'Archive']] },
];
function subnav(active) {
  const groupHtml = ({ label, items }) => {
    const lis = items.map(([key, label]) => key === active
      ? `<li aria-current="page">${esc(t(label))}</li>`
      : `<li><a href="${esc(pageHref(key))}">${esc(t(label))}</a></li>`).join('');
    return label
      ? `<div class="subnav-group" role="group" aria-label="${esc(t(label))}"><p class="subnav-heading" aria-hidden="true">${esc(t(label))}</p><ul>${lis}</ul></div>`
      : `<ul>${lis}</ul>`;
  };
  return `<nav class="subnav" aria-label="${esc(t('Domain report pages'))}">${SUBNAV_GROUPS.map(groupHtml).join('')}</nav>`;
}

/**
 * A tiny redirect stub written at a page's OLD basename after a rename. Meta-
 * refresh covers the no-JS case; the inline script re-appends location.hash so a
 * deep link like `accessibility.html#VS-1a2b` lands on the renamed page at the
 * right finding. `dest` is the new basename (locale suffix already applied by
 * the caller); both files live in the same directory.
 */
export function redirectStub(dest, lang = getLocale()) {
  const url = `${dest}.html`;
  return `<!doctype html>
<html lang="${esc(lang)}">
<head>
<meta charset="utf-8">
<title>${esc(t('Moved'))}</title>
<link rel="canonical" href="${esc(url)}">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=${esc(url)}">
<script>location.replace(${JSON.stringify(url)} + location.hash);</script>
</head>
<body>
<p>${t('This page has moved to <a href="@url">@url</a>.', { '@url': esc(url) })}</p>
</body>
</html>
`;
}

/**
 * A consistent empty-state page for a criterion that had no data this week.
 * Keeps the full shared nav so navigation never breaks and the page reads as
 * "we evaluate this, there just wasn't data this week" rather than 404.
 */
function emptyCriterionPage(target, summary, { active, label, message, extra = '' }) {
  const L = t(label);
  const body = `
<h1>${esc(target.domain)}: ${esc(L)} — ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav(active)}
<p class="meta">${esc(t(message))}</p>
${extra}
<p class="note">${t('This criterion is evaluated for every domain, but a given week\'s sample may not include pages with data for it. Check the <a href="archive.html">archive</a> for other weeks, or the <a href="index.html">overview</a>.')}</p>`;
  return layout({
    title: `${target.domain} ${L} ${summary.week} | vital-scans`,
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${esc(L)}</li>`,
    body,
    depth: 3,
    page: active,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * A sortable data table (progressive enhancement: fully usable without
 * JS; columns become click-to-sort when JS is on). Numeric columns sort
 * numerically via a data-sort value. `cols` is [{label, num}], `rows` is
 * arrays of { html, sort } cells.
 */
function sortableTable(caption, cols, rows) {
  const thead = cols
    .map((c, i) => `<th scope="col"${c.num ? ' class="num"' : ''}><button type="button" class="sort-btn" data-col="${i}">${esc(t(c.label))}<span class="sort-ind" aria-hidden="true"></span></button></th>`)
    .join('');
  const body = rows
    .map((r) => `<tr>${r.map((cell, i) => (i === 0
      ? `<th scope="row" data-sort="${esc(String(cell.sort))}">${cell.html}</th>`
      : (cols[i]?.num
        ? `<td class="num" data-sort="${esc(String(cell.sort))}">${cell.html}</td>`
        : `<td data-sort="${esc(String(cell.sort))}">${cell.html}</td>`))).join('')}</tr>`)
    .join('\n');
  return `<table class="sortable">
<caption>${esc(caption)} <span class="bug-meta">${t('— click a column heading to sort')}</span></caption>
<thead><tr>${thead}</tr></thead>
<tbody>${body}</tbody>
</table>`;
}

// One small script, included on pages with sortable tables. Tables work
// fully without it; this just adds click-to-sort. No external deps.
const SORT_SCRIPT = `<script>
(function () {
  for (const table of document.querySelectorAll('table.sortable')) {
    const tbody = table.tBodies[0];
    table.querySelectorAll('th .sort-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const col = +btn.dataset.col;
        const asc = btn.dataset.dir !== 'asc';
        table.querySelectorAll('.sort-btn').forEach((b) => { b.removeAttribute('data-dir'); b.querySelector('.sort-ind').textContent = ''; });
        btn.dataset.dir = asc ? 'asc' : 'desc';
        btn.querySelector('.sort-ind').textContent = asc ? ' ▲' : ' ▼';
        const rows = [...tbody.rows];
        rows.sort((ra, rb) => {
          const a = ra.cells[col].dataset.sort, b = rb.cells[col].dataset.sort;
          const na = parseFloat(a), nb = parseFloat(b);
          const cmp = (!isNaN(na) && !isNaN(nb)) ? na - nb : String(a).localeCompare(String(b));
          return asc ? cmp : -cmp;
        });
        rows.forEach((r) => tbody.appendChild(r));
      });
    });
  }
})();
</script>`;

/**
 * One combined "Broken links & errors" section. Broken links (from the
 * link-check engine) and pages that returned a non-404 error status
 * (e.g. 403/5xx — 404s are already covered by broken-link checking, so
 * listing them again is redundant). Returns '' when there's nothing.
 */
function linksAndErrorsSection(summary, csvHref = null) {
  const broken = summary.linkCheck?.broken ?? [];
  // Non-404 error pages only (404s show up via broken-link checking).
  const errors = (summary.errorPages ?? []).filter((e) => Number(e.status) !== 404);
  if (broken.length === 0 && errors.length === 0) return '';

  const brokenRows = broken
    .map((b) => {
      const history = b.weeksBroken > 1
        ? ` <span class="bug-meta">(${t('broken for @n weeks, first seen @date', { '@n': b.weeksBroken, '@date': esc(b.firstSeen) })})</span>`
        : (b.firstSeen ? ` <span class="bug-meta">(${t('first seen @date', { '@date': esc(b.firstSeen) })})</span>` : '');
      return `<tr><th scope="row">${urlCell(b.url)}${history}</th><td>${esc(b.status || b.reason)}</td><td>${t('broken link')}</td><td>${linkedFrom(b.foundOn)}</td></tr>`;
    })
    .join('\n');
  const errorRows = errors
    .map((e) => `<tr><th scope="row">${urlCell(e.url)}</th><td>${esc(e.status)}</td><td>${t('page error')}</td><td>${t('n/a')}</td></tr>`)
    .join('\n');
  const dlLink = csvHref ? ` · <a href="${esc(csvHref)}">${t('Download CSV')}</a>` : '';

  return `<section aria-labelledby="h-links">
${heading('h-links', t('Broken links & errors'))}
<p class="meta">${t('Broken links found on scanned pages, plus scanned pages that themselves returned a non-404 error (e.g. 403 or 5xx — 404s are already captured as broken links).')}${dlLink}</p>
<table>
<caption>${t('@broken broken link(s) and @errors page error(s) in @week.', { '@broken': broken.length, '@errors': errors.length, '@week': esc(summary.week) })}</caption>
<thead><tr><th scope="col">${t('URL')}</th><th scope="col">${t('Status')}</th><th scope="col">${t('Type')}</th><th scope="col">${t('Linked from')}</th></tr></thead>
<tbody>${brokenRows}${errorRows}</tbody>
</table>
</section>`;
}

/** Delta rendered as text first; symbol is reinforcement, not the meaning. */
function delta(n, { goodWhenDown = true, unit = '' } = {}) {
  if (n === 0) return `<span class="delta same">${t('no change')}</span>`;
  const worse = goodWhenDown ? n > 0 : n < 0;
  const cls = worse ? 'worse' : 'better';
  const word = worse ? t('worse') : t('better');
  const sign = n > 0 ? '+' : '';
  return `<span class="delta ${cls}">${sign}${esc(n)}${unit} ${word}</span>`;
}

function sparkline(values, width = 220, height = 36) {
  if (values.length < 2 || values.some((value) => !Number.isFinite(value))) return '';
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = max - min || 1;
  const pts = values
    .map((v, i) => `${((i / (values.length - 1)) * (width - 4) + 2).toFixed(1)},${(height - 4 - ((v - min) / span) * (height - 8) + 2).toFixed(1)}`)
    .join(' ');
  return `<svg class="spark" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="2"/></svg>`;
}

/**
 * One stat cell for the `<dl class="ledger">` grid: a localized label, a
 * preformatted value, and — when the data is there — its week-over-week change
 * and trend. Composes the existing `delta()` and `sparkline()` so any headline
 * number can carry the same "number + ▲/▼ + trend" treatment across pages.
 * `value` is already-formatted (route counts through `fmtMedian`/`kb`/`nf` at
 * the call site); only the label is localized here. Returns a `<div>` — wrap
 * several in `<dl class="ledger">`.
 */
export function statTile(label, value, { deltaN = null, deltaOpts = {}, spark = null, tone = null } = {}) {
  const d = deltaN != null ? ` ${delta(deltaN, deltaOpts)}` : '';
  const s = Array.isArray(spark) && spark.length > 1 ? ` ${sparkline(spark)}` : '';
  const cls = tone ? ` class="stat-${esc(tone)}"` : '';
  return `<div${cls}><dt>${t(label)}</dt><dd>${value}${d}${s}</dd></div>`;
}

/**
 * A collapsed-by-default drill-down: supporting detail demoted below the Layer-1
 * conclusion, with a visible count in the summary ("14 issue types ▸"). The
 * heading keeps its `id` (still a valid fragment target — browsers auto-open the
 * <details> when navigating to a fragment inside it), so existing `#h-…` deep
 * links keep working. Native <details>, so it works with JavaScript off.
 * `title` and `count` are already localized; `inner` is section body HTML.
 */
function drilldown(id, title, count, inner) {
  const countHtml = count ? ` <span class="drill-count">${esc(count)}</span>` : '';
  return `<details class="drilldown">
<summary><h2 id="${esc(id)}" class="drill-title">${esc(title)}${countHtml}</h2></summary>
<div class="drill-body">
${inner}
</div>
</details>`;
}

/**
 * Accessible light/dark theme toggle, following the light-dark-mode skill
 * from mgifford/accessibility-skills:
 *  - defaults to prefers-color-scheme; manual choice persists in localStorage
 *  - aria-label contains the visible "Theme" label and describes the ACTION,
 *    updated on click (label-content-name-mismatch, WCAG 2.5.3)
 *  - shows the moon in light mode (action: go dark) and sun in dark mode
 *  - keyboard-operable native <button>, placed after nav, not sticky
 * JS in the reports is progressive only (theme toggle, Explorer filters,
 * triage/exclusion helpers); with JS off, every page's core content and
 * prefers-color-scheme still apply.
 */
function themeToggle() {
  return `<button id="theme-toggle" type="button" class="theme-toggle" aria-label="${esc(t('Theme'))}: ${esc(t('Switch to dark mode'))}" aria-pressed="false" hidden>
  <svg class="icon-sun" aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="20" height="20">
    <circle cx="12" cy="12" r="5" fill="currentColor"/>
    <path stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"
      d="M12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/>
  </svg>
  <svg class="icon-moon" aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="20" height="20">
    <path fill="currentColor" d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/>
  </svg>
  <span class="theme-label">${t('Theme')}</span>
</button>
<script>
  (function () {
    var btn = document.getElementById('theme-toggle');
    if (!btn) return;
    btn.hidden = false; // only show the control when JS can drive it
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    function current() {
      var attr = document.documentElement.getAttribute('data-theme');
      return attr || (mq.matches ? 'dark' : 'light');
    }
    function sync() {
      var dark = current() === 'dark';
      // The accessible name starts with the visible "Theme" label (WCAG 2.5.3)
      // and then describes the action/state. Both parts stay translated.
      btn.setAttribute('aria-label', ${JSON.stringify(t('Theme'))} + ': ' + (dark ? ${JSON.stringify(t('Switch to light mode'))} : ${JSON.stringify(t('Switch to dark mode'))}));
      btn.setAttribute('aria-pressed', String(dark));
    }
    sync();
    btn.addEventListener('click', function () {
      var next = current() === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('vital-theme', next); } catch (e) {}
      sync();
    });
    mq.addEventListener && mq.addEventListener('change', sync);
  })();
</script>`;
}

/**
 * Accessible multi-week line chart: labeled inline SVG with a visually-
 * hidden data table fallback (the SVG is aria-hidden; screen readers get
 * the table). No JavaScript. `points` is [{ week, value }]; lowerIsBetter
 * controls the caption wording only.
 */
/**
 * Multi-series chart: pages affected by axe severity (Critical / Serious /
 * Moderate / Minor) over time. Four lines in one SVG, distinguished by both
 * stroke dash pattern and label — not color alone, so it works in
 * monochrome and for color-blind users.
 */
function severityTrendChart(series) {
  const LEVELS = [
    { key: 'critical', label: t('Critical'), dash: 'none' },
    { key: 'serious',  label: t('Serious'),  dash: '6 3' },
    { key: 'moderate', label: t('Moderate'), dash: '3 3' },
    { key: 'minor',    label: t('Minor'),    dash: '1 4' },
  ];

  // Derive pages-affected per severity from axe.rules in each week's summary.
  const pts = series.map((s) => {
    const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
    for (const r of Object.values(s.axe?.rules ?? {})) {
      const imp = r.impact?.toLowerCase();
      if (imp in counts) counts[imp] += r.pages ?? 0;
    }
    return { week: s.week, ...counts };
  });

  if (pts.length < 2) return '';

  // Skip levels that are zero in every week (keeps the chart clean when data
  // is sparse).
  const activeLevels = LEVELS.filter((l) => pts.some((p) => p[l.key] > 0));
  if (activeLevels.length === 0) return '';

  const W = 640, H = 200, padL = 44, padR = 90, padT = 16, padB = 28;
  const allVals = activeLevels.flatMap((l) => pts.map((p) => p[l.key]));
  const maxVal = Math.max(...allVals, 1);
  const x = (i) => padL + (i / (pts.length - 1)) * (W - padL - padR);
  const y = (v) => H - padB - (v / maxVal) * (H - padT - padB);
  const xlabels = [0, Math.floor((pts.length - 1) / 2), pts.length - 1]
    .filter((v, i, a) => a.indexOf(v) === i)
    .map((i) => `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="axis">${esc(pts[i].week.slice(5))}</text>`)
    .join('');
  const ylabels = `<text x="4" y="${(y(maxVal) + 4).toFixed(1)}" class="axis">${maxVal}</text><text x="4" y="${(y(0) + 4).toFixed(1)}" class="axis">0</text>`;

  const lines = activeLevels.map((l) => {
    const poly = pts.map((p, i) => `${x(i).toFixed(1)},${y(p[l.key]).toFixed(1)}`).join(' ');
    const dots = pts.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p[l.key]).toFixed(1)}" r="2.5" fill="currentColor"/>`).join('');
    // Inline legend label at the end of each line.
    const lastPt = pts[pts.length - 1];
    const labelY = y(lastPt[l.key]);
    return `<g>
  <polyline points="${poly}" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="${l.dash}"/>
  ${dots}
  <text x="${(x(pts.length - 1) + 6).toFixed(1)}" y="${(labelY + 4).toFixed(1)}" class="axis" text-anchor="start">${esc(l.label)}</text>
</g>`;
  }).join('\n');

  // Data table for the no-JS / screen-reader baseline.
  const tableRows = pts.map((p) =>
    `<tr><th scope="row">${esc(p.week)}</th>${activeLevels.map((l) => `<td>${p[l.key]}</td>`).join('')}</tr>`
  ).join('');
  const table = `<table class="visually-hidden">
<caption>${t('Pages affected by axe severity, by week')}</caption>
<thead><tr><th scope="col">${t('Week')}</th>${activeLevels.map((l) => `<th scope="col">${esc(l.label)}</th>`).join('')}</tr></thead>
<tbody>${tableRows}</tbody>
</table>`;

  const ariaLabel = t('Axe violations by severity over @n weeks.', { '@n': pts.length }) + ' ' +
    activeLevels.map((l) => t('@label: @from → @to pages', { '@label': l.label, '@from': pts[0][l.key], '@to': pts[pts.length - 1][l.key] })).join('; ') + '.';

  const manifest = buildMultiLineManifest(
    t('Pages affected by axe severity'),
    t('Pages affected'),
    activeLevels.map((l) => ({ key: l.label, points: pts.map((p) => ({ week: p.week, value: p[l.key] })) }))
  );

  return `<figure class="chart"${parachartAttr(manifest)}>
<figcaption>${t('Pages affected by axe severity over @n weeks (lower is better)', { '@n': pts.length })}</figcaption>
<svg viewBox="0 0 ${W} ${H}" class="linechart chart-fallback" role="img" aria-label="${esc(ariaLabel)}" preserveAspectRatio="xMidYMid meet">
  ${lines}
  ${xlabels}${ylabels}
</svg>
${table}
</figure>`;
}

/**
 * Open-finding burndown by severity: the count of distinct open findings in each
 * severity band over time. Same accessible pattern as severityTrendChart (dash-
 * distinguished lines + a visually-hidden data table + a ParaCharts manifest),
 * but plots finding *counts* from the burndown series (progress.severityBurndown)
 * rather than pages affected — the "is the backlog shrinking?" view.
 */
function severityBurndownChart(burndown) {
  const LEVELS = [
    { key: 'critical', label: t('Critical'), dash: 'none' },
    { key: 'serious',  label: t('Serious'),  dash: '6 3' },
    { key: 'moderate', label: t('Moderate'), dash: '3 3' },
    { key: 'minor',    label: t('Minor'),    dash: '1 4' },
  ];
  const pts = burndown ?? [];
  if (pts.length < 2) return '';
  const activeLevels = LEVELS.filter((l) => pts.some((p) => (p[l.key] ?? 0) > 0));
  if (activeLevels.length === 0) return '';

  const W = 640, H = 200, padL = 44, padR = 90, padT = 16, padB = 28;
  const maxVal = Math.max(...activeLevels.flatMap((l) => pts.map((p) => p[l.key] ?? 0)), 1);
  const x = (i) => padL + (i / (pts.length - 1)) * (W - padL - padR);
  const y = (v) => H - padB - (v / maxVal) * (H - padT - padB);
  const xlabels = [0, Math.floor((pts.length - 1) / 2), pts.length - 1]
    .filter((v, i, a) => a.indexOf(v) === i)
    .map((i) => `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="axis">${esc(pts[i].week.slice(5))}</text>`)
    .join('');
  const ylabels = `<text x="4" y="${(y(maxVal) + 4).toFixed(1)}" class="axis">${maxVal}</text><text x="4" y="${(y(0) + 4).toFixed(1)}" class="axis">0</text>`;
  const lines = activeLevels.map((l) => {
    const poly = pts.map((p, i) => `${x(i).toFixed(1)},${y(p[l.key] ?? 0).toFixed(1)}`).join(' ');
    const dots = pts.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p[l.key] ?? 0).toFixed(1)}" r="2.5" fill="currentColor"/>`).join('');
    const labelY = y(pts[pts.length - 1][l.key] ?? 0);
    return `<g>
  <polyline points="${poly}" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="${l.dash}"/>
  ${dots}
  <text x="${(x(pts.length - 1) + 6).toFixed(1)}" y="${(labelY + 4).toFixed(1)}" class="axis" text-anchor="start">${esc(l.label)}</text>
</g>`;
  }).join('\n');
  const tableRows = pts.map((p) =>
    `<tr><th scope="row">${esc(p.week)}</th>${activeLevels.map((l) => `<td>${p[l.key] ?? 0}</td>`).join('')}</tr>`
  ).join('');
  const table = `<table class="visually-hidden">
<caption>${t('Open findings by severity, by week')}</caption>
<thead><tr><th scope="col">${t('Week')}</th>${activeLevels.map((l) => `<th scope="col">${esc(l.label)}</th>`).join('')}</tr></thead>
<tbody>${tableRows}</tbody>
</table>`;
  const ariaLabel = t('Open findings by severity over @n weeks.', { '@n': pts.length }) + ' ' +
    activeLevels.map((l) => t('@label: @from → @to pages', { '@label': l.label, '@from': pts[0][l.key] ?? 0, '@to': pts[pts.length - 1][l.key] ?? 0 })).join('; ') + '.';
  const manifest = buildMultiLineManifest(
    t('Open findings by severity'),
    t('Open findings'),
    activeLevels.map((l) => ({ key: l.label, points: pts.map((p) => ({ week: p.week, value: p[l.key] ?? 0 })) }))
  );
  return `<figure class="chart"${parachartAttr(manifest)}>
<figcaption>${t('Open findings by severity over @n weeks (lower is better)', { '@n': pts.length })}</figcaption>
<svg viewBox="0 0 ${W} ${H}" class="linechart chart-fallback" role="img" aria-label="${esc(ariaLabel)}" preserveAspectRatio="xMidYMid meet">
  ${lines}
  ${xlabels}${ylabels}
</svg>
${table}
</figure>`;
}

/**
 * One "Fixed this week" / "Dropped from this week's sample" list item: pattern
 * id, severity, summary, and — when the finding carries a recorded affected
 * page (lastAffectedPages, added in src/lib/findings.js) — a link to a
 * representative page as evidence. Degrades to plain text (no dead link) when
 * no page is recorded, e.g. for ledger entries written before this field
 * existed (spec.md C-01: no forced migration).
 */
function progressListItem(f) {
  const page = (f.lastAffectedPages ?? [])[0];
  const label = `<span class="pattern-id">${esc(f.id)}</span> ${esc(f.summary ?? f.ruleId ?? f.id)}`;
  const body = page ? `<a href="${esc(page)}">${label}</a>` : label;
  return `<li><span class="sev-badge">${esc(t(f.severity ?? 'Undetermined'))}</span> ${body}</li>`;
}

/**
 * Layer-1 progress panel: clean-week streak badges, a client-side triage-
 * completion count, the open-finding severity burndown, and the lists of
 * findings resolved this week. All optional — the section is omitted when
 * there's nothing to show. `progress` carries { fixed, fixedUnconfirmed,
 * burndown, streaks } from src/lib/progress.
 */
function progressSection(progress, bugs) {
  const fixed = progress?.fixed ?? [];
  const fixedUnconfirmed = progress?.fixedUnconfirmed ?? [];
  const burndown = progress?.burndown ?? [];
  const strk = progress?.streaks ?? [];
  const chart = severityBurndownChart(burndown);
  const ids = bugs.map((b) => b.instance_id);
  if (!fixed.length && !fixedUnconfirmed.length && !chart && !strk.length && !ids.length) return '';

  const badges = strk.length ? `<ul class="streaks" aria-label="${esc(t('Clean-week streaks'))}">${strk
    .map((s) => {
      const label = t(s.severity.charAt(0).toUpperCase() + s.severity.slice(1));
      return `<li class="streak-badge">✓ ${esc(t('@n week(s) with no @severity findings', { '@n': nf(s.weeks), '@severity': label }))}</li>`;
    }).join('')}</ul>` : '';

  const triage = ids.length ? `<p class="triage-progress" hidden data-triage-ids="${esc(JSON.stringify(ids))}" data-tmpl="${esc(t('@done of @total triaged'))}"><span class="tp-count"></span></p>
${triageCompletionScript()}` : '';

  const fixedList = fixed.length ? `<h3 class="progress-sub">${t('Fixed this week')}</h3>
<ul class="fixed-list">${fixed.slice(0, 15).map(progressListItem).join('')}</ul>${fixed.length > 15 ? `<p class="bug-meta">${t('…and more — @more.', { '@more': t('@n finding(s)', { '@n': nf(fixed.length) }) })}</p>` : ''}` : '';

  // Never merge coverage-lost findings into "Fixed this week" — a disappearance
  // we can't positively confirm as remediated stays visibly separate (issue #222).
  const fixedUnconfirmedList = fixedUnconfirmed.length ? `<h3 class="progress-sub">${t("Dropped from this week's sample")}</h3>
<p class="bug-meta">${t('These stopped appearing in scan results, but their pages were not re-checked this week — this is not a confirmed fix.')}</p>
<ul class="fixed-list fixed-list-unconfirmed">${fixedUnconfirmed.slice(0, 15).map(progressListItem).join('')}</ul>${fixedUnconfirmed.length > 15 ? `<p class="bug-meta">${t('…and more — @more.', { '@more': t('@n finding(s)', { '@n': nf(fixedUnconfirmed.length) }) })}</p>` : ''}` : '';

  return `<section aria-labelledby="h-progress">
${heading('h-progress', t('Progress'))}
${badges}
${triage}
${chart}
${fixedList}
${fixedUnconfirmedList}
</section>`;
}

// Fills the "X of N triaged" count from the visitor's localStorage triage
// decisions (key vital-triage:<instance_id>, same as the accessibility page).
// Progressive enhancement: the line is hidden until JS computes it, so with JS
// off nothing misleading is shown.
function triageCompletionScript() {
  return `<script>
(function () {
  var el = document.querySelector('.triage-progress');
  if (!el) return;
  var ids; try { ids = JSON.parse(el.getAttribute('data-triage-ids') || '[]'); } catch (e) { return; }
  var done = 0;
  for (var i = 0; i < ids.length; i++) {
    try { var r = localStorage.getItem('vital-triage:' + ids[i]); if (r) { var d = JSON.parse(r); if (d && d.status) done++; } } catch (e) {}
  }
  var tmpl = el.getAttribute('data-tmpl') || '@done of @total triaged';
  el.querySelector('.tp-count').textContent = tmpl.split('@done').join(done).split('@total').join(ids.length);
  el.hidden = false;
})();
</script>`;
}

/**
 * Multi-series Lighthouse trend chart with one line each for Performance,
 * Accessibility, Best Practices, and SEO.
 */
function lighthouseCategoryTrendChart(series) {
  const CATEGORIES = [
    { key: 'medianPerformance', label: t('Performance'), dash: 'none' },
    { key: 'medianAccessibility', label: t('Accessibility'), dash: '6 3' },
    { key: 'medianBestPractices', label: t('Best practices'), dash: '3 3' },
    { key: 'medianSeo', label: t('SEO'), dash: '1 4' },
  ];

  const pts = series.map((s) => ({
    week: s.week,
    medianPerformance: s.lighthouse?.medianPerformance ?? null,
    medianAccessibility: s.lighthouse?.medianAccessibility ?? null,
    medianBestPractices: s.lighthouse?.medianBestPractices ?? null,
    medianSeo: s.lighthouse?.medianSeo ?? null,
  }));

  const activeCategories = CATEGORIES.filter((c) => pts.some((p) => p[c.key] != null));
  if (pts.length < 2 || activeCategories.length === 0) return '';

  const W = 640, H = 200, padL = 44, padR = 120, padT = 16, padB = 28;
  const x = (i) => padL + (i / (pts.length - 1)) * (W - padL - padR);
  const y = (v) => H - padB - (v / 100) * (H - padT - padB);
  const xlabels = [0, Math.floor((pts.length - 1) / 2), pts.length - 1]
    .filter((v, i, a) => a.indexOf(v) === i)
    .map((i) => `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="axis">${esc(pts[i].week.slice(5))}</text>`)
    .join('');
  const ylabels = `<text x="4" y="${(y(100) + 4).toFixed(1)}" class="axis">100</text><text x="4" y="${(y(0) + 4).toFixed(1)}" class="axis">0</text>`;

  const lines = activeCategories.map((c) => {
    const seriesPts = pts.map((p, i) => ({ i, value: p[c.key] })).filter((p) => p.value != null);
    if (seriesPts.length < 2) return '';
    const poly = seriesPts.map((p) => `${x(p.i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
    const dots = seriesPts.map((p) => `<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="2.5" fill="currentColor"/>`).join('');
    const lastPt = seriesPts[seriesPts.length - 1];
    return `<g>
  <polyline points="${poly}" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="${c.dash}"/>
  ${dots}
  <text x="${(x(lastPt.i) + 6).toFixed(1)}" y="${(y(lastPt.value) + 4).toFixed(1)}" class="axis" text-anchor="start">${esc(c.label)}</text>
</g>`;
  }).join('\n');

  const tableRows = pts.map((p) =>
    `<tr><th scope="row">${esc(p.week)}</th>${activeCategories.map((c) => `<td>${p[c.key] ?? 'n/a'}</td>`).join('')}</tr>`
  ).join('');
  const table = `<table class="visually-hidden">
<caption>${t('Lighthouse category scores by week')}</caption>
<thead><tr><th scope="col">${t('Week')}</th>${activeCategories.map((c) => `<th scope="col">${esc(c.label)}</th>`).join('')}</tr></thead>
<tbody>${tableRows}</tbody>
</table>`;

  const ariaLabel = t('Lighthouse category scores over @n weeks (0 to 100).', { '@n': pts.length });

  const manifest = buildMultiLineManifest(
    t('Lighthouse category scores'),
    t('Score (0-100)'),
    activeCategories.map((c) => ({ key: c.label, points: pts.map((p) => ({ week: p.week, value: p[c.key] })) }))
  );

  return `<figure class="chart"${parachartAttr(manifest)}>
<figcaption>${t('Lighthouse category scores over @n weeks', { '@n': pts.length })}</figcaption>
<svg viewBox="0 0 ${W} ${H}" class="linechart chart-fallback" role="img" aria-label="${esc(ariaLabel)}" preserveAspectRatio="xMidYMid meet">
  ${lines}
  ${xlabels}${ylabels}
</svg>
${table}
</figure>`;
}

function lineChart(title, points, { unit = '', lowerIsBetter = true, neutral = false } = {}) {
  const pts = points.filter((p) => p.value != null);
  if (pts.length < 2) {
    return `<p class="meta">${t('@title: not enough weeks yet for a trend.', { '@title': esc(title) })}</p>`;
  }
  const W = 640, H = 180, padL = 40, padR = 12, padT = 16, padB = 28;
  const vals = pts.map((p) => p.value);
  const max = Math.max(...vals);
  const min = Math.min(...vals, 0);
  const span = max - min || 1;
  const x = (i) => padL + (i / (pts.length - 1)) * (W - padL - padR);
  const y = (v) => H - padB - ((v - min) / span) * (H - padT - padB);
  const poly = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const dots = pts.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="2.5" fill="currentColor"/>`).join('');
  // A few x labels (first, middle, last) and y gridline labels (min/max).
  const xlabels = [0, Math.floor((pts.length - 1) / 2), pts.length - 1]
    .filter((v, idx, a) => a.indexOf(v) === idx)
    .map((i) => `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="axis">${esc(pts[i].week.slice(5))}</text>`)
    .join('');
  const ylabels = `<text x="4" y="${(y(max) + 4).toFixed(1)}" class="axis">${max}</text><text x="4" y="${(y(min) + 4).toFixed(1)}" class="axis">${min}</text>`;
  const first = pts[0].value, last = pts[pts.length - 1].value;
  const change = last - first;
  const better = lowerIsBetter ? change < 0 : change > 0;
  // Neutral metrics (word count, technologies detected) have no inherent
  // "better" direction, so report the movement without a better/worse verdict.
  const trend = change === 0
    ? t('unchanged')
    : neutral
      ? `${first}${unit} → ${last}${unit}`
      : `${better ? t('better') : t('worse')} (${first}${unit} → ${last}${unit})`;

  const table = `<table class="visually-hidden"><caption>${t('@title by week', { '@title': esc(title) })}</caption>
<thead><tr><th scope="col">${t('Week')}</th><th scope="col">${esc(title)}</th></tr></thead>
<tbody>${pts.map((p) => `<tr><th scope="row">${esc(p.week)}</th><td>${p.value}${esc(unit)}</td></tr>`).join('')}</tbody></table>`;

  // Progressive enhancement: the SVG + table below are the no-JS baseline. The
  // data-parachart attribute carries a ParaCharts manifest; the loader script
  // (PARACHART_LOADER) lazy-imports the runtime, mounts an accessible
  // <para-chart>, and hides the SVG fallback. If JS is off or the runtime
  // fails to load, the SVG + table remain — nothing regresses.
  const manifest = buildLineManifest(title, title, pts, { unit });

  return `<figure class="chart"${parachartAttr(manifest)}>
<figcaption>${t('@title over @n weeks — @trend', { '@title': esc(title), '@n': pts.length, '@trend': esc(trend) })}</figcaption>
<svg viewBox="0 0 ${W} ${H}" class="linechart chart-fallback" role="img" aria-label="${t('@title trend: @trend', { '@title': esc(title), '@trend': esc(trend) })}" preserveAspectRatio="xMidYMid meet">
  <polyline points="${poly}" fill="none" stroke="currentColor" stroke-width="2"/>
  ${dots}${xlabels}${ylabels}
</svg>
${table}
</figure>`;
}

function trendPoints(series, pick) {
  return series.map((s) => ({ week: s.week, value: pick(s) }));
}

function chartGroup(id, title, level, charts) {
  const content = charts.filter(Boolean).join('\n');
  if (!content) return '';
  return `<section aria-labelledby="${esc(id)}">
${heading(id, title, level)}
${content}
</section>`;
}

function layout({ title, breadcrumb, body, depth, extraScript = '', page = '', apiFinding = null, target = null }) {
  const base = '../'.repeat(depth);
  // Machine-discoverable pointers to the underlying JSON API and its docs —
  // present on every page so a page found in isolation (deep link, search
  // result) still leads an agent or tool to structured data, not just HTML.
  // apiFinding (set only on pages backed by a single domain+week) links this
  // exact page's findings.json; the two `help` links are unconditional.
  const apiLink = apiFinding
    ? `<link rel="alternate" type="application/json" href="${esc(`${base}api/v1/${apiFinding.key}/${apiFinding.week}/findings.json`)}" title="This page's findings as JSON">\n`
    : '';
  const relatedLinks = `${apiLink}<link rel="alternate" type="application/json" href="${esc(`${base}api/catalog.json`)}" title="API catalog">
<link rel="help" href="${repoBlobBase()}/API.md" title="JSON API documentation">
<link rel="help" href="${repoBlobBase()}/MCP.md" title="Local MCP server documentation">`;
  return `<!DOCTYPE html>
<html lang="${esc(getLocale())}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#083b3d">
${target?.unlisted ? '<meta name="robots" content="noindex">\n' : ''}<title>${esc(title)}</title>
<link rel="icon" href="${base}${FAVICON_FILENAME}" type="image/svg+xml">
<link rel="icon" href="${base}${FAVICON_PNG_FILENAME}" type="image/png" sizes="64x64">
<link rel="stylesheet" href="${base}style.css">
<link rel="llms.txt" href="${base}llms.txt" title="Machine-readable guide for LLMs and agents">
${relatedLinks}
<script>
  // Apply the saved theme before first paint to avoid a flash of the
  // wrong colour scheme. No saved choice = follow the OS (prefers-color-scheme).
  try {
    var t = localStorage.getItem('vital-theme');
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  } catch (e) {}
</script>
${languageRuntime(page)}
</head>
<body>
<a class="skip" href="#main">${t('Skip to content')}</a>
<header>
  <p class="brand"><a href="${base}index${localeSuffix()}.html"><img class="brand-mark" src="${base}${FAVICON_FILENAME}" alt="" width="28" height="28"> <span>vital-scans</span></a> <span class="tag">${t('open quality ledger')}</span></p>
  ${breadcrumb ? `<nav aria-label="${esc(t('Breadcrumb'))}"><ol class="crumbs">${breadcrumb}</ol></nav>` : ''}
  ${languageSwitcher(page)}
  ${themeToggle()}
</header>
<main id="main">
${body}
</main>
<footer>
  <p>${t('Built in the open with <a href="https://github.com/dequelabs/axe-core">axe-core</a> and <a href="https://github.com/Siteimprove/alfa">Siteimprove Alfa</a>; emissions estimated with <a href="https://github.com/thegreenwebfoundation/co2.js">co2.js</a> (SWD v4 model).')}</p>
  <p>${t('This project follows public commitments to <a href="https://mgifford.github.io/ACCESSIBILITY.md/">accessibility</a> and <a href="https://mgifford.github.io/SUSTAINABILITY.md/">sustainability</a>, and the <a href="https://w3c.github.io/sustainableweb-wsg/">W3C Web Sustainability Guidelines</a>.')}</p>
  <p>${t('Automated checks find roughly a third of accessibility barriers. A clean report is a floor, not a finish line.')}</p>
  <p>${apiFinding
      ? t('Machine-readable data for this page is available through the <a href="@apiUrl">Vital Core JSON API</a>. Developers using an MCP-compatible coding assistant can connect through the <a href="@mcpUrl">Vital MCP server</a>.', {
          '@apiUrl': esc(`${base}api/v1/${apiFinding.key}/${apiFinding.week}/findings.json`),
          '@mcpUrl': `${repoBlobBase()}/MCP.md`,
        })
      : t('Machine-readable data for this site is available through the <a href="@apiUrl">Vital Core JSON API</a>. Developers using an MCP-compatible coding assistant can connect through the <a href="@mcpUrl">Vital MCP server</a>.', {
          '@apiUrl': esc(`${base}api/v1/index.json`),
          '@mcpUrl': `${repoBlobBase()}/MCP.md`,
        })}</p>
</footer>
${INTERACTIVE_CHARTS ? paraChartLoader(base) : ''}
${target ? webmcpBridgeScript(target) : ''}
${extraScript}
</body>
</html>`;
}

/**
 * Progressive-enhancement loader for ParaCharts. Emitted on every report page;
 * a no-op unless the page has `.chart[data-parachart]` figures. Lazy-imports
 * the vendored runtime (so the 2.8 MB AGPL bundle never blocks first paint or
 * the no-JS baseline), then for each chart builds a <para-chart> from the
 * figure's manifest, mounts it, and hides the static SVG fallback. If the
 * import fails, the SVG + data table remain untouched.
 */
function paraChartLoader(base) {
  return `<script type="module">
const figs = document.querySelectorAll('.chart[data-parachart]');
if (figs.length) {
  import('${base}paracharts.js').then(() => {
    const priorScroll = { x: window.scrollX, y: window.scrollY };
    const priorFocus = document.activeElement;
    const mounted = [];
    let disabled = false;

    const disableCharts = () => {
      if (disabled) return;
      disabled = true;
      mounted.forEach(({ chart, fallback }) => {
        try { chart.remove(); } catch (e) {}
        if (fallback) fallback.hidden = false;
      });
    };

    // If the vendor chart runtime throws, immediately fall back to static SVG
    // charts so the page remains interactive.
    const isParaChartsError = (evt) => {
      const file = String(evt && evt.filename ? evt.filename : '');
      const msg = String(evt && evt.message ? evt.message : '');
      return file.includes('paracharts.js') || msg.toLowerCase().includes('parachart');
    };
    const onWindowError = (evt) => {
      if (!isParaChartsError(evt)) return;
      disableCharts();
    };
    const onUnhandledRejection = (evt) => {
      const reason = evt && evt.reason ? evt.reason : null;
      const stack = String(reason && reason.stack ? reason.stack : '');
      const msg = String(reason && reason.message ? reason.message : reason || '');
      if (stack.includes('paracharts.js') || msg.toLowerCase().includes('parachart')) {
        disableCharts();
      }
    };
    window.addEventListener('error', onWindowError, true);
    window.addEventListener('unhandledrejection', onUnhandledRejection, true);

    // para-chart (Lit-based) calls .focus() asynchronously during its render
    // cycle (e.g. _sparkBrailleRef.focus()), which scrolls the viewport to
    // whichever chart rendered last. Intercept every focusin that fires inside
    // a para-chart shadow host for a short window after mount and suppress the
    // resulting scroll. This is capture-phase so it fires before the scroll.
    const restoreScroll = () => window.scrollTo(priorScroll.x, priorScroll.y);
    const focusGuard = (e) => {
      if (e.target && e.target.tagName && e.target.tagName.toLowerCase() === 'para-chart') {
        restoreScroll();
      }
    };
    document.addEventListener('focusin', focusGuard, true);

    figs.forEach((fig) => {
      if (disabled) return;
      let manifest;
      try { manifest = fig.getAttribute('data-parachart'); } catch (e) { return; }
      if (!manifest) return;
      const chart = document.createElement('para-chart');
      chart.setAttribute('manifestType', 'content');
      chart.setAttribute('type', 'line');
      chart.setAttribute('manifest', manifest);
      chart.style.display = 'block';
      chart.style.width = '100%';
      chart.style.maxWidth = '640px';
      chart.style.aspectRatio = '16 / 7';
      const fallback = fig.querySelector('.chart-fallback');
      if (fallback) fallback.hidden = true;
      fig.insertBefore(chart, fig.firstChild ? fig.firstChild.nextSibling : null);
      mounted.push({ chart, fallback });
    });

    if (priorFocus && typeof priorFocus.focus === 'function') {
      priorFocus.focus({ preventScroll: true });
    }
    restoreScroll();
    // Belt-and-suspenders: re-restore after Lit's async render settles.
    requestAnimationFrame(() => {
      restoreScroll();
      requestAnimationFrame(restoreScroll);
    });
    // Remove guards after charts have had time to finish their initial render.
    setTimeout(() => {
      document.removeEventListener('focusin', focusGuard, true);
      window.removeEventListener('error', onWindowError, true);
      window.removeEventListener('unhandledrejection', onUnhandledRejection, true);
    }, 3000);
  }).catch(() => { /* keep the SVG + table fallback */ });
}
</script>`;
}

function ruleTable(caption, rules, kind, engineKey, csvLinks = { byRule: {} }) {
  const ids = Object.keys(rules).sort((a, b) => rules[b].pages - rules[a].pages || rules[b].count - rules[a].count);
  if (ids.length === 0) return `<p>${t('No @kind findings this week.', { '@kind': esc(kind) })}</p>`;
  const rows = ids
    .map((id) => {
      const r = rules[id];
      const link = r.helpUrl ?? r.ruleUrl;
      const plain = rulePlainLabel(engineKey, id, { help: r.help });
      const label = plain ? `${esc(plain)} <span class="bug-meta">[${esc(id)}]</span>` : esc(id);
      const csv = csvLinks.byRule?.[`${engineKey}:${id}`];
      return `<tr>
  <th scope="row">${link ? `<a href="${esc(link)}">${label}</a>` : label}</th>
  <td>${r.impact ? esc(r.impact) : t('n/a')}</td>
  <td class="num">${r.pages}</td>
  <td class="num">${r.count}</td>
  <td>${(r.examplePages ?? []).map((u) => `<a href="${esc(u)}">${esc(new URL(u).pathname)}</a>`).join('<br>')}</td>
  <td>${csv ? `<a href="${esc(csv)}">${t('all @n pages (CSV)', { '@n': r.pages })}</a>` : '—'}</td>
</tr>`;
    })
    .join('\n');
  return `<table>
<caption>${esc(caption)}</caption>
<thead><tr><th scope="col">${t('Rule')}</th><th scope="col">${t('Impact')}</th><th scope="col" class="num">${t('Pages affected')}</th><th scope="col" class="num">${t('Instances')}</th><th scope="col">${t('Example pages')}</th><th scope="col">${t('All affected')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>`;
}

const SHARED_CLASSES = ['shared_component', 'mixed', 'candidate_shared_component'];

function sharedBadgeText(scope) {
  if (!scope || !SHARED_CLASSES.includes(scope.classification)) return '';
  const label = scope.component_label ?? scope.component_id ?? '';
  if (scope.classification === 'shared_component') return t('Shared component: @label (verified)', { '@label': label });
  if (scope.classification === 'mixed') return t('Partly in shared component: @label', { '@label': label });
  return t('Possible shared component: @label (unverified)', { '@label': label });
}

/**
 * One short answer to "how many URLs, how many implementations, how much is a
 * shared component?", placed where readers start. Empty unless the target
 * configured component_signatures or page_families.
 */
function scopeSummaryLine(summary, href) {
  const model = summary.sharedComponents ?? null;
  const families = summary.pageFamilies ?? null;
  if (!model && !families) return '';
  const parts = [t('@urls distinct URLs scanned (@audited audited).', { '@urls': nf(summary.pagesScanned ?? 0), '@audited': nf(summary.pagesAudited ?? 0) })];
  if (families) {
    parts.push(t('@in of them belong to @fam declared page familie(s), counted as @fam implementation(s); the other @out have no established implementation count.', { '@in': nf(families.urls_in_families), '@fam': nf(families.known_implementation_count), '@out': nf(families.urls_outside_families) }));
  }
  if (model) {
    const names = model.components.filter((c) => c.verified).map((c) => c.label).join(', ');
    parts.push(t('@shared of @total engine findings are verified shared-component findings@names; every observation is still counted.', { '@shared': nf(model.counts.shared_component), '@total': nf(model.counts.engine_findings), '@names': names ? ` (${names})` : '' }));
  }
  return `<p class="note scope-summary">${parts.map(esc).join(' ')} <a href="${esc(href)}">${t('Scope of analysis')}</a></p>`;
}

function evidenceCoverageSection(summary) {
  const c = summary.evidenceCoverage;
  if (!c || !c.findings_total) return '';
  const row = (label, value) => `<tr><th scope="row">${esc(label)}</th><td>${value}</td></tr>`;
  return `<section class="evidence-coverage" aria-labelledby="h-evidence-coverage">
<h2 id="h-evidence-coverage">${t('Evidence coverage')}</h2>
<p class="meta">${t('@with of @total findings have element evidence; @locator have a usable locator; @region have semantic-region evidence; @repro are eligible for deterministic reproduction.', {
  '@with': nf(c.findings_with_detailed_evidence),
  '@total': nf(c.findings_total),
  '@locator': nf(c.usable_locator.captured),
  '@region': nf(c.semantic_region.captured),
  '@repro': nf(c.reproduction.eligible),
})} ${t('Counts are findings, not element occurrences.')}</p>
<details>
<summary>${t('Coverage details')}</summary>
<table>
<caption>${t('Finding-level evidence coverage')}</caption>
<thead><tr><th scope="col">${t('Evidence')}</th><th scope="col">${t('Status')}</th></tr></thead>
<tbody>
${row(t('Element evidence'), t('Captured @n · not captured @m · not applicable to this engine @a · unsupported DOM boundary @u · no stored examples @x', {
  '@n': nf(c.element_evidence.captured), '@m': nf(c.element_evidence.not_captured), '@a': nf(c.element_evidence.not_applicable),
  '@u': nf(c.element_evidence.unsupported_dom_boundary), '@x': nf(c.element_evidence.no_stored_examples),
}))}
${row(t('Usable locator'), t('Captured @n · unavailable @m', { '@n': nf(c.usable_locator.captured), '@m': nf(c.usable_locator.unavailable) }))}
${row(t('Semantic region'), t('Captured @n · no containing landmark @m · unavailable @u', {
  '@n': nf(c.semantic_region.captured), '@m': nf(c.semantic_region.no_containing_landmark), '@u': nf(c.semantic_region.unavailable),
}))}
${row(t('Widget type'), t('Captured @n · no widget @m · unavailable @u', {
  '@n': nf(c.widget.captured), '@m': nf(c.widget.no_widget), '@u': nf(c.widget.unavailable),
}))}
${row(t('Configured component'), t('Attributed @n · unattributed @m', { '@n': nf(c.component.attributed), '@m': nf(c.component.unattributed) }))}
${row(t('Historical screenshot'), t('Available @n · unavailable @m', { '@n': nf(c.screenshot.available), '@m': nf(c.screenshot.unavailable) }))}
${row(t('Playwright reproduction'), t('Eligible @n · unavailable @m', { '@n': nf(c.reproduction.eligible), '@m': nf(c.reproduction.unavailable) }))}
${row(t('Detailed evidence'), t('@n with · @m without', { '@n': nf(c.findings_with_detailed_evidence), '@m': nf(c.findings_without_detailed_evidence) }))}
</tbody></table>
<p class="meta">${t('A missing locator is not evidence that the page has no landmark or that a component is absent. Screenshots and page detail follow the retention policy.')}</p>
</details>
</section>`;
}

function nextActionsSection(summary, bugs, reporting = {}) {
  const cc = summary.componentClusters;
  const actions = cc?.top_actions ?? [];
  if (!actions.length) return '';

  const jsonAttr = (value) => {
    try {
      return esc(JSON.stringify(value ?? []));
    } catch {
      return '[]';
    }
  };

  const byRule = new Map((bugs ?? []).map((bug) => {
    const b = sanitizeBugEvidence(bug);
    return [`${b.engine_key}:${b.rule_id}`, b];
  }));
  let sharedInTop = 0;
  const rows = actions.slice(0, 10).map((a) => {
    const bug = byRule.get(`${a.engine_key}:${a.rule_id}`);
    const who = bug?.impact?.groups?.length
      ? bug.impact.groups.map((g) => g.group).slice(0, 3).join(', ')
      : t('Requires manual testing.');
    const wcag = bug?.wcag_sc ? `${bug.wcag_sc}${bug.wcag_name ? ` — ${bug.wcag_name}` : ''}` : t('undetermined');
    const actionEvidence = sanitizeEvidence({ xpath: a.representative_selector || a.selector_path, html_snippet: a.representative_snippet });
    const snippet = actionEvidence.html ? `<pre><code>${esc(actionEvidence.html)}</code></pre>` : '';
    const selector = actionEvidence.selector || '';
    const tip = bug?.remediation_tip || bug?.suggested_fix || '';
    const ruleLabel = bug?.rule_label || bug?.rule_id || a.rule_id;
    const scope = bug?.component_scope;
    const sharedBadge = sharedBadgeText(scope);
    if (sharedBadge && SHARED_CLASSES.includes(scope.classification)) sharedInTop++;
    const clusterTitle = `${ruleLabel} · ${a.design_components?.[0] || scope?.component_label || t('unattributed component')}`;
    const examplePages = (bug?.example_pages ?? []).slice(0, 10).map((url) => redactUrl(url));
    const affectedPages = (a.affected_pages ?? []).slice(0, 10).map((url) => redactUrl(url));
    const examples = (bug?.examples ?? []).slice(0, 3).map((e) => ({
      url: e.url ?? null,
      xpath: e.xpath ?? null,
      html_snippet: e.html_snippet ?? null,
    }));
    const steps = (bug?.steps_to_reproduce ?? []).slice(0, 5);

    return `<tr class="next-action-row"
  data-action-id="${esc(a.id)}"
  data-title="${esc(clusterTitle)}"
  data-rule-id="${esc(a.rule_id)}"
  data-rule-label="${esc(ruleLabel)}"
  data-wcag="${esc(wcag)}"
  data-severity="${esc(a.severity)}"
  data-pages="${esc(String(a.pages_affected))}"
  data-findings="${esc(String(a.instances))}"
  data-selector="${esc(selector)}"
  data-snippet="${esc(actionEvidence.html || '')}"
  data-remediation="${esc(tip)}"
  data-impact="${esc(who)}"
  data-testing-environment="${esc(bug?.testing_environment || '')}"
  data-steps="${jsonAttr(steps)}"
  data-example-pages="${jsonAttr(examplePages)}"
  data-affected-pages="${jsonAttr(affectedPages)}"
  data-examples="${jsonAttr(examples)}"
  data-csv="${esc(a.affected_pages_csv || '')}"
  data-bug-link="${esc(bug?.instance_id ? `#${bug.instance_id}` : '')}">
  <th scope="row">
    ${bug?.instance_id ? `<a href="#${esc(bug.instance_id)}">${esc(clusterTitle)}</a>` : esc(clusterTitle)}
    ${sharedBadge ? `<div><span class="source-badge">${esc(sharedBadge)}</span></div>` : ''}
    <div class="bug-meta">${esc(a.estimated_fix_impact.statement)}</div>
    ${selector ? `<div class="bug-meta"><strong>${t('XPath / selector')}:</strong> <code>${esc(selector)}</code></div>` : ''}
    ${snippet}
  </th>
  <td><span class="sev-badge">${esc(t(a.severity))}</span></td>
  <td class="num">${a.pages_affected}</td>
  <td>${esc(who)}</td>
  <td>${esc(tip || '—')}</td>
  <td>${a.affected_pages_csv ? `<a href="${esc(a.affected_pages_csv)}">${t('pages (CSV)')}</a>` : '—'}</td>
  <td>
    <div class="next-action-controls">
      <label class="triage-label">${t('Decision')}
        <select class="action-status" data-action-id="${esc(a.id)}">
          <option value="">${t('— not reviewed —')}</option>
          <option value="fix-now">${t('Fix now')}</option>
          <option value="defer">${t('Defer')}</option>
        </select>
      </label>
      <label class="triage-label">${t('Assigned to')}
        <input class="action-owner" data-action-id="${esc(a.id)}" type="text" placeholder="${esc(t('Team/member'))}">
      </label>
      <label class="triage-label">${t('Notes')}
        <input class="action-notes" data-action-id="${esc(a.id)}" type="text" placeholder="${esc(t('Why this decision?'))}">
      </label>
      <div class="action-copy-wrap">
        <button type="button" class="triage-btn action-copy-gh" data-action-id="${esc(a.id)}">${t('Copy as issue')}</button>
        <button type="button" class="triage-btn action-copy-jira" data-action-id="${esc(a.id)}">${t('Copy for JIRA')}</button>
      </div>
    </div>
  </td>
</tr>`;
  }).join('\n');

  const usage = (cc.design_component_usage ?? []).slice(0, 5);
  const dsBlock = cc.design_system && cc.design_system !== 'none'
    ? `<p class="meta">${t('Design-system alignment')} (${esc(cc.design_system)}${cc.design_system_theme ? ` / ${esc(cc.design_system_theme)}` : ''}). ${usage.length ? usage.map((u) => `${esc(u.component)}: ${u.share_percent}% ${t('of sampled rule findings')}`).join(' · ') : t('No design-system components detected in sampled findings.')} ${cc.drift_clusters?.length ? t('@n possible lookalike cluster(s) without system prefixes.', { '@n': cc.drift_clusters.length }) : ''}</p>`
    : '';

  const outsideIds = cc.top_action_ids_outside_components;
  const clusterById = new Map((cc.clusters ?? []).map((cluster) => [cluster.id, cluster]));
  const outsideRows = sharedInTop > 0 && Array.isArray(outsideIds)
    ? outsideIds.map((id) => clusterById.get(id)).filter(Boolean).map((a) => {
      const bug = byRule.get(`${a.engine_key}:${a.rule_id}`);
      const title = `${bug?.rule_label || bug?.rule_id || a.rule_id}`;
      const tip = bug?.remediation_tip || bug?.suggested_fix || '';
      return `<tr><th scope="row">${bug?.instance_id ? `<a href="#${esc(bug.instance_id)}">${esc(title)}</a>` : esc(title)} <span class="bug-meta">${esc(a.engine_key === 'axe-core' ? 'axe' : a.engine_key)}:${esc(a.rule_id)}</span></th><td><span class="sev-badge">${esc(t(a.severity))}</span></td><td class="num">${a.pages_affected}</td><td>${esc(tip || '—')}</td></tr>`;
    }).join('\n')
    : '';
  const sharedNote = sharedInTop > 0
    ? `<p class="note">${t('@n of these 10 actions are findings in a shared component, ranked here by the same score as the rest. The page-specific list below leaves out only verified shared-component findings; it is a diagnostic view, not a complete assessment.', { '@n': sharedInTop })}</p>`
    : '';
  const outsideBlock = outsideRows
    ? `<h3 id="h-next-actions-page-specific">${t('Top actions outside verified shared components (diagnostic)')}</h3>
<table>
<caption>${t('Top observed component clusters that are not verified shared-component findings. Decisions are recorded in the queue above.')}</caption>
<thead><tr><th scope="col">${t('Cluster')}</th><th scope="col">${t('Severity')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col">${t('How to fix')}</th></tr></thead>
<tbody>${outsideRows}</tbody>
</table>`
    : '';
  return `<section aria-labelledby="h-next-actions">
${heading('h-next-actions', t('Next 10 actions'))}
<p class="meta">${t('Clusters are fingerprinted by normalized selector path + rule id + snippet shape. Rank score = (severity weight × pages affected) / distinct components for the rule. Clustered observations are review candidates, not verified fixes or ownership assignments.')}</p>
${dsBlock}
${sharedNote}
<div class="triage-io" hidden id="action-io">
  <span class="triage-io-label">${t('Action queue decisions:')}</span>
  <button type="button" id="action-export" class="triage-btn">${t('Export (.json)')}</button>
  <label class="triage-btn triage-import-label"><input type="file" id="action-import" accept=".json" style="display:none">${t('Import (.json)')}</label>
  <button type="button" id="action-share" class="triage-btn">${t('Copy share payload')}</button>
  <span id="action-io-status" class="triage-io-status" aria-live="polite"></span>
</div>
<table>
<caption>${t('Top 10 observed component clusters for review.')}</caption>
<thead><tr><th scope="col">${t('Cluster')}</th><th scope="col">${t('Severity')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col">${t('Who it affects')}</th><th scope="col">${t('How to fix')}</th><th scope="col">${t('Evidence')}</th><th scope="col">${t('Decision')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>
${outsideBlock}
${nextActionsScript()}
</section>`;
}

function nextActionsScript() {
  return `<script>
(function () {
  'use strict';
  var KEY = 'vital-next-action:';
  var ioBar = document.getElementById('action-io');
  if (!ioBar) return;
  ioBar.hidden = false;

  function getRow(id) {
    return document.querySelector('.next-action-row[data-action-id="' + id + '"]');
  }
  function load(id) {
    try { var raw = localStorage.getItem(KEY + id); return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; }
  }
  function save(id, data) {
    try { localStorage.setItem(KEY + id, JSON.stringify(data)); } catch (e) {}
  }
  function setStatus(msg) {
    var el = document.getElementById('action-io-status');
    if (!el) return;
    el.textContent = msg;
    setTimeout(function () { el.textContent = ''; }, 5000);
  }

  document.querySelectorAll('.action-status').forEach(function (el) {
    var id = el.getAttribute('data-action-id');
    var cur = load(id);
    if (cur.status) el.value = cur.status;
    el.addEventListener('change', function () {
      var next = load(id); next.status = el.value; save(id, next);
    });
  });
  document.querySelectorAll('.action-owner').forEach(function (el) {
    var id = el.getAttribute('data-action-id');
    var cur = load(id);
    if (cur.owner) el.value = cur.owner;
    el.addEventListener('input', function () {
      var next = load(id); next.owner = el.value; save(id, next);
    });
  });
  document.querySelectorAll('.action-notes').forEach(function (el) {
    var id = el.getAttribute('data-action-id');
    var cur = load(id);
    if (cur.notes) el.value = cur.notes;
    el.addEventListener('input', function () {
      var next = load(id); next.notes = el.value; save(id, next);
    });
  });

  function collect() {
    var out = {};
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (!k || !k.startsWith(KEY)) continue;
      try { out[k.slice(KEY.length)] = JSON.parse(localStorage.getItem(k)); } catch (e) {}
    }
    return out;
  }

  var exportBtn = document.getElementById('action-export');
  if (exportBtn) exportBtn.addEventListener('click', function () {
    var entries = collect();
    var count = Object.keys(entries).length;
    if (!count) { setStatus(${JSON.stringify(t('No triage decisions to export.'))}); return; }
    var payload = JSON.stringify({ version: 1, exported: new Date().toISOString(), type: 'next-actions', entries: entries }, null, 2);
    var blob = new Blob([payload], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'vital-next-actions-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setStatus(${JSON.stringify(t('Exported @count decision(s).'))}.replace('@count', count));
  });

  var shareBtn = document.getElementById('action-share');
  if (shareBtn) shareBtn.addEventListener('click', async function () {
    var entries = collect();
    var count = Object.keys(entries).length;
    if (!count) { setStatus(${JSON.stringify(t('No triage decisions to export.'))}); return; }
    try {
      await navigator.clipboard.writeText(JSON.stringify({ version: 1, type: 'next-actions', entries: entries }));
      setStatus(${JSON.stringify(t('Copied.'))});
    } catch (e) {
      setStatus(${JSON.stringify(t('Import failed: @msg'))}.replace('@msg', e.message || 'clipboard error'));
    }
  });

  var importInput = document.getElementById('action-import');
  if (importInput) importInput.addEventListener('change', function (e) {
    var file = e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var data = JSON.parse(ev.target.result);
        if (!data.entries || typeof data.entries !== 'object') throw new Error(${JSON.stringify(t('invalid format — missing entries object'))});
        var count = 0;
        Object.keys(data.entries).forEach(function (id) {
          var entry = data.entries[id];
          if (!entry || typeof entry !== 'object') return;
          save(id, entry);
          var s = document.querySelector('.action-status[data-action-id="' + id + '"]');
          if (s && entry.status != null) s.value = entry.status;
          var o = document.querySelector('.action-owner[data-action-id="' + id + '"]');
          if (o && entry.owner != null) o.value = entry.owner;
          var n = document.querySelector('.action-notes[data-action-id="' + id + '"]');
          if (n && entry.notes != null) n.value = entry.notes;
          count++;
        });
        setStatus(${JSON.stringify(t('Imported @count decision(s).'))}.replace('@count', count));
      } catch (err) {
        setStatus(${JSON.stringify(t('Import failed: @msg'))}.replace('@msg', err.message));
      }
      e.target.value = '';
    };
    reader.readAsText(file);
  });

  function markdownFromRow(row) {
    var title = row.getAttribute('data-title') || row.getAttribute('data-rule-id') || 'Accessibility issue';
    var out = [];
    out.push('## ' + title);
    out.push('');
    out.push('- **Rule:** ' + (row.getAttribute('data-rule-label') || row.getAttribute('data-rule-id') || 'n/a'));
    out.push('- **WCAG:** ' + (row.getAttribute('data-wcag') || 'undetermined'));
    out.push('- **Severity:** ' + (row.getAttribute('data-severity') || 'Moderate'));
    out.push('- **Frequency:** ' + (row.getAttribute('data-findings') || '0') + ' findings on ' + (row.getAttribute('data-pages') || '0') + ' pages');
    out.push('- **Who is impacted:** ' + (row.getAttribute('data-impact') || 'Requires manual testing.'));
    out.push('');
    out.push('### Representative selector');
    out.push((row.getAttribute('data-selector') || 'n/a'));
    if (row.getAttribute('data-snippet')) {
      out.push('');
      out.push('### Representative snippet');
      out.push('~~~html');
      out.push(row.getAttribute('data-snippet'));
      out.push('~~~');
    }
    out.push('');
    out.push('### Remediation');
    out.push((row.getAttribute('data-remediation') || 'Requires manual testing and design review.'));
    out.push('');
    out.push('### Examples');
    var examplePages = parseJsonAttr(row, 'data-example-pages');
    var affectedPages = parseJsonAttr(row, 'data-affected-pages');
    var examples = parseJsonAttr(row, 'data-examples');
    if (examplePages.length) out.push('- Example pages: ' + examplePages.join(', '));
    if (affectedPages.length) out.push('- Affected page sample: ' + affectedPages.join(', '));
    if (examples.length) {
      examples.forEach(function (ex, idx) {
        out.push('- Example ' + (idx + 1) + ': ' + ((ex && ex.url) || 'n/a') + ((ex && ex.xpath) ? ' | ' + ex.xpath : ''));
        if (ex && ex.html_snippet) {
          out.push('~~~html');
          out.push(ex.html_snippet);
          out.push('~~~');
        }
      });
    }
    if (!examplePages.length && !affectedPages.length && !examples.length) {
      out.push('- Not captured by automated scan — requires manual testing.');
    }
    out.push('');
    out.push('### Evidence');
    var csv = row.getAttribute('data-csv');
    var bug = row.getAttribute('data-bug-link');
    if (csv) out.push('- Affected pages CSV: ' + csv);
    if (bug) out.push('- Full scanner detail: ${PAGES.accessibility}.html' + bug);
    out.push('');
    out.push('### Testing environment');
    out.push((row.getAttribute('data-testing-environment') || 'Not captured by automated scan — requires manual testing.'));
    out.push('');
    out.push('### Steps to reproduce');
    var steps = parseJsonAttr(row, 'data-steps');
    if (steps.length) {
      steps.forEach(function (step, i) {
        out.push((i + 1) + '. ' + step);
      });
    } else {
      out.push('1. Not captured by automated scan — requires manual testing.');
    }
    out.push('');
    out.push('### Manual testing follow-up');
    out.push('- Verify with keyboard only and at least one screen reader.');
    out.push('- Confirm no regression in the design-system component variant(s).');
    return out.join('\\n');
  }

  function jiraFromRow(row) {
    var title = row.getAttribute('data-title') || row.getAttribute('data-rule-id') || 'Accessibility issue';
    var out = [];
    out.push('h3. ' + title);
    out.push('');
    out.push('*Rule:* ' + (row.getAttribute('data-rule-label') || row.getAttribute('data-rule-id') || 'n/a'));
    out.push('*WCAG:* ' + (row.getAttribute('data-wcag') || 'undetermined'));
    out.push('*Severity:* ' + (row.getAttribute('data-severity') || 'Moderate'));
    out.push('*Frequency:* ' + (row.getAttribute('data-findings') || '0') + ' findings on ' + (row.getAttribute('data-pages') || '0') + ' pages');
    out.push('*Who is impacted:* ' + (row.getAttribute('data-impact') || 'Requires manual testing.'));
    out.push('');
    out.push('h4. Selector');
    out.push('{{' + (row.getAttribute('data-selector') || 'n/a') + '}}');
    if (row.getAttribute('data-snippet')) {
      out.push('');
      out.push('h4. Snippet');
      out.push('{code:html}');
      out.push(row.getAttribute('data-snippet'));
      out.push('{code}');
    }
    out.push('');
    out.push('h4. Remediation');
    out.push((row.getAttribute('data-remediation') || 'Requires manual testing and design review.'));
    out.push('');
    out.push('h4. Examples');
    var examplePages = parseJsonAttr(row, 'data-example-pages');
    var affectedPages = parseJsonAttr(row, 'data-affected-pages');
    var examples = parseJsonAttr(row, 'data-examples');
    if (examplePages.length) out.push('*Example pages:* ' + examplePages.join(', '));
    if (affectedPages.length) out.push('*Affected page sample:* ' + affectedPages.join(', '));
    if (examples.length) {
      examples.forEach(function (ex, idx) {
        out.push('* Example ' + (idx + 1) + ': ' + ((ex && ex.url) || 'n/a') + ((ex && ex.xpath) ? ' | ' + ex.xpath : ''));
        if (ex && ex.html_snippet) {
          out.push('{code:html}');
          out.push(ex.html_snippet);
          out.push('{code}');
        }
      });
    }
    if (!examplePages.length && !affectedPages.length && !examples.length) {
      out.push('* Not captured by automated scan — requires manual testing.');
    }
    out.push('');
    out.push('h4. Testing environment');
    out.push((row.getAttribute('data-testing-environment') || 'Not captured by automated scan — requires manual testing.'));
    out.push('');
    out.push('h4. Steps to reproduce');
    var steps = parseJsonAttr(row, 'data-steps');
    if (steps.length) {
      steps.forEach(function (step, i) {
        out.push('# ' + (i + 1) + '. ' + step);
      });
    } else {
      out.push('# 1. Not captured by automated scan — requires manual testing.');
    }
    out.push('');
    out.push('h4. Manual testing');
    out.push('* Keyboard-only verification required');
    out.push('* Screen reader verification required');
    return out.join('\\n');
  }

  function parseJsonAttr(row, name) {
    try {
      var raw = row.getAttribute(name);
      if (!raw) return [];
      var data = JSON.parse(raw);
      return Array.isArray(data) ? data : [];
    } catch (e) {
      return [];
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      setStatus(${JSON.stringify(t('Copied.'))});
    } catch (e) {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); setStatus(${JSON.stringify(t('Copied.'))}); }
      catch (err) { setStatus(${JSON.stringify(t('Import failed: @msg'))}.replace('@msg', err.message || 'copy error')); }
      document.body.removeChild(ta);
    }
  }

  document.querySelectorAll('.action-copy-gh').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var id = btn.getAttribute('data-action-id');
      var row = getRow(id);
      if (!row) return;
      copyText(markdownFromRow(row));
    });
  });
  document.querySelectorAll('.action-copy-jira').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var id = btn.getAttribute('data-action-id');
      var row = getRow(id);
      if (!row) return;
      copyText(jiraFromRow(row));
    });
  });
})();
<\/script>`;
}

/**
 * Structured per-rule bug reports following the best-practices format.
 * Each report is a collapsible block — semantic, keyboard-operable, and
 * JavaScript-free (native <details>). Prioritized so the most actionable
 * issues appear first. Downloadable as CSV, Markdown,
 * and JSON. csvBugsHref is the relative path to bugs.csv (may be null).
 */
function falsePositiveHelp() {
  return `<details id="false-positive-help" class="false-positive-help">
<summary>${t('False positives and false assurance')}</summary>
<p>${t('Automated findings are candidate defects. Tools do not understand context: a logo can look like a contrast failure, a link can look generic without its surrounding text, and a rule can be wrong about how a name is calculated. A finding that cannot be reproduced may be a false positive, not a fix.')}</p>
<p>${t('The reverse is also true: a clean scan is not proof of conformance. Automated tools detect only a subset of barriers, and presence checks (such as an image having any alt text) do not prove the content is useful.')}</p>
<p>${t('If this finding is wrong, open it in the Finding Explorer and record “false positive” or “not reproduced” in the manual review record with what you observed. VITAL does not store that record or treat the finding as fixed.')}</p>
<p class="meta">${t('See the Department for Education guidance on')} <a href="https://accessibility.education.gov.uk/tools-testing/false-positives">${t('false positives and false assurance')}</a>.</p>
</details>`;
}

function liveInspectHelp() {
  return `<details id="live-inspect-help" class="live-inspect-help" open>
<summary>${t('Install the VITAL Inspect bookmarklet (one time)')}</summary>
<p>${t('VITAL reports are static, so the highlight runs in your browser on the live page. This bookmarklet is page-level, not per finding: install it once, then use a finding’s Highlight on site link. Alfa findings without element evidence cannot be highlighted.')}</p>
<p>${t('Show your bookmarks bar, then drag the button into it.')}</p>
<div class="bookmarklet-visual" role="img" aria-label="${esc(t('A browser bookmarks bar with the VITAL Inspect button ready to be dragged into it.'))}">
  <div class="bookmarklet-visual-bar">
    <span class="bookmarklet-visual-button">VITAL Inspect</span>
    <span class="bookmarklet-visual-arrow" aria-hidden="true">←</span>
    <span class="bookmarklet-visual-label">${t('Bookmarks bar')}</span>
  </div>
  <p class="bookmarklet-visual-hint">${t('Drag it here')}</p>
</div>
<ol class="bookmarklet-steps">
<li>${t('Show the bookmarks bar:')} <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> (${t('Windows/Linux')}) ${t('or')} <kbd>⌘</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> (${t('Mac')}). ${t('In Safari, use View → Show Favorites Bar.')}</li>
<li>${t('Drag the VITAL Inspect button into the bookmarks bar.')}</li>
<li>${t('Open a finding and choose “Highlight on site”.')}</li>
<li>${t('On the page that opens, click the VITAL Inspect bookmark.')}</li>
</ol>
<p class="bookmarklet-install"><a class="bookmarklet-link bookmarklet-button" href="${esc(inspectBookmarklet())}" draggable="true" data-inspect-version="${INSPECT_VERSION}"><span class="bookmarklet-icon" aria-hidden="true">★</span> <span>${t('VITAL Inspect')}</span> <small>${t('v@version · Drag me to the bookmarks bar', { '@version': INSPECT_VERSION })}</small></a></p>
<p class="meta"><strong>${t('Updated November 2026 (v@version).', { '@version': INSPECT_VERSION })}</strong> ${t('If you installed VITAL Inspect earlier, drag the button again to replace it. Older copies can reject newer inspection codes and lack the scrolling and hidden-element handling.')}</p>
<details class="inspect-ways">
<summary>${t('Which inspection should I use?')}</summary>
<dl>
<dt>${t('View historical evidence')}</dt><dd>${t('Use the Finding Explorer to see what VITAL recorded for this finding. A screenshot, when enabled, is a historical capture, not the live page.')}</dd>
<dt>${t('Highlight on the live site')}</dt><dd>${t('Use the bookmarklet to locate the recorded element in the current page. Locating it does not re-test the accessibility violation.')}</dd>
<dt>${t('Highlight text on the live site')}</dt><dd>${t('Use the native text-fragment link when the finding has visible text. It highlights text, may choose the first match, and does not show the VITAL panel.')}</dd>
<dt>${t('Reproduce with Playwright')}</dt><dd>${t('Download the generated test to check whether the recorded rule still fails on the recorded element.')}</dd>
<dt>${t('Manual validation')}</dt><dd>${t('Use the prompts and blank review record to investigate user impact with a keyboard, screen reader or other assistive technology. VITAL does not store the review or mark it complete.')}</dd>
</dl>
</details>
<details class="mcp-help">
<summary>${t('Playwright MCP (Chrome or Edge only)')}</summary>
<p>${t('The Copy Playwright MCP prompt action is shown only in Chromium browsers. It requires the Playwright browser extension connected to your existing Chrome or Edge profile. It is an optional developer path; it is not the VITAL Inspect bookmarklet and it does not run inside Firefox or Safari.')}</p>
<p><a href="https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm" rel="external">${t('Install the Playwright browser extension')}</a></p>
</details>
<p class="meta">${t('If dragging does not work, use Copy bookmarklet, then create a bookmark manually and paste the code as its address.')} <button type="button" class="copy-bookmarklet" hidden>${t('Copy bookmarklet')}</button></p>
<details class="bookmarklet-manual">
<summary>${t('Dragging not working? Add it manually')}</summary>
<ol>
<li>${t('Right-click the VITAL Inspect button and choose “Copy link” (or use Copy bookmarklet).')}</li>
<li>${t('Open your browser’s bookmark manager and add a new bookmark.')}</li>
<li>${t('Paste the copied code as the bookmark’s address/URL and name it “VITAL Inspect”.')}</li>
<li>${t('Open a finding’s Highlight on site link, then click the new bookmark.')}</li>
</ol>
<p class="meta">${t('Bookmarklets work in desktop browsers. Some browsers hide the bookmarks bar by default; the shortcut above shows it.')}</p>
</details>
<p class="meta">${t('The overlay shows the recorded rule, selector, WCAG mapping and fix text. It sends nothing and is not stored. It follows the recorded selector; if the element has changed, it says so rather than guessing.')}</p>
<p class="meta">${t('If the site uses its URL fragment for routing, or the highlight link does not carry the code, use Copy inspection code and paste it when the bookmarklet asks.')}</p>
<p class="meta">${t('If you cannot locate the element, do not close the finding as fixed. Record “not reproduced” or “false positive” in the Finding Explorer’s manual review record; a missing highlight is unverified evidence.')}</p>
<p class="meta">${t('Browser restriction: a page with a strict script-src Content-Security-Policy can block bookmarklets. Do not weaken the site policy; use the Finding Explorer or the Playwright reproduction instead.')}</p>
<details class="bookmarklet-troubleshoot">
<summary>${t('Clicked VITAL Inspect and nothing happened?')}</summary>
<ol>
<li>${t('Reinstall the bookmarklet from this page. Older copies can reject newer inspection codes.')}</li>
<li>${t('Check the page’s Content-Security-Policy; a strict script-src blocks bookmarklets.')}</li>
<li>${t('Copy the inspection code and paste it when the bookmarklet asks, especially on sites that use the URL fragment for routing.')}</li>
<li>${t('If the site blocks automated browsers, copy the page URL into your normal browser or use the local inspector from the repository.')}</li>
</ol>
</details>
</details>`;
}

function inspectCopyScript() {
  return `<script>
(function () {
  document.addEventListener('click', function (event) {
    var openInspect = event.target.closest && event.target.closest('.inspect-open');
    if (openInspect) {
      var host = openInspect.parentNode;
      var status = host.querySelector('.inspect-launch-status');
      if (!status) {
        status = document.createElement('span');
        status.className = 'bug-meta inspect-launch-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        host.appendChild(status);
      }
      status.textContent = ' Live page opened in a new tab. If the VITAL panel does not appear, the bookmarklet is missing, out of date or blocked. Use the no-install text link or Copy inspection code, or reinstall VITAL Inspect from the top of this page. A missing highlight means the occurrence is unverified, not fixed.';
      return;
    }
    var copyBookmarklet = event.target.closest && event.target.closest('.copy-bookmarklet');
    if (copyBookmarklet) {
      var link = document.querySelector('.bookmarklet-link');
      if (!link) return;
      var bookmarklet = link.getAttribute('href') || '';
      var originalBookmarkletText = copyBookmarklet.textContent;
      var restoreBookmarklet = function () { copyBookmarklet.textContent = originalBookmarkletText; };
      var copiedBookmarklet = function () { copyBookmarklet.textContent = 'Copied'; setTimeout(restoreBookmarklet, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(bookmarklet).then(copiedBookmarklet).catch(function () { window.prompt('Copy this bookmarklet code', bookmarklet); });
      } else {
        window.prompt('Copy this bookmarklet code', bookmarklet);
      }
      return;
    }
    var copyText = event.target.closest && event.target.closest('.copy-text');
    if (copyText) {
      var copyValue = copyText.getAttribute('data-copy-text') || '';
      var copyOriginal = copyText.textContent;
      var copyDone = function () { copyText.textContent = 'Copied'; setTimeout(function () { copyText.textContent = copyOriginal; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(copyValue).then(copyDone).catch(function () { window.prompt('Copy this value', copyValue); });
      } else {
        window.prompt('Copy this value', copyValue);
      }
      return;
    }
    var mcpButton = event.target.closest && event.target.closest('.mcp-copy');
    if (mcpButton) {
      var prompt = mcpButton.getAttribute('data-mcp-prompt') || '';
      var originalMcpText = mcpButton.textContent;
      var restoreMcp = function () { mcpButton.textContent = originalMcpText; };
      var copiedMcp = function () { mcpButton.textContent = 'Copied'; setTimeout(restoreMcp, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(prompt).then(copiedMcp).catch(function () { window.prompt('Copy this Playwright MCP prompt', prompt); });
      } else {
        window.prompt('Copy this Playwright MCP prompt', prompt);
      }
      return;
    }
    var button = event.target.closest && event.target.closest('.inspect-copy');
    if (!button) return;
    var code = button.getAttribute('data-inspect-code') || '';
    var reset = function () { button.textContent = 'Copy inspection code'; };
    var done = function () { button.textContent = 'Copied'; setTimeout(reset, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(done).catch(function () { window.prompt('Copy this inspection code', code); });
    } else {
      window.prompt('Copy this inspection code', code);
    }
  });
  var chromium = /Chrome|Chromium|Edg/.test(navigator.userAgent) && !/Firefox|OPR/.test(navigator.userAgent);
  Array.prototype.forEach.call(document.querySelectorAll('.inspect-copy, .copy-bookmarklet'), function (button) { button.hidden = false; });
  Array.prototype.forEach.call(document.querySelectorAll('.mcp-copy'), function (button) { if (chromium) button.hidden = false; });
  Array.prototype.forEach.call(document.querySelectorAll('.mcp-only, .mcp-help'), function (node) { if (!chromium) node.hidden = true; });
})();
<\/script>`;
}

/**
 * The per-finding inspection cell. Keep the default path short: users need to
 * know that the live page opens first and the bookmarklet is clicked second.
 * The lower-level copy paths stay available without dominating every finding.
 */
function copyTextButton(label, value) {
  return `<button type="button" class="copy-text" data-copy-text="${esc(value)}">${esc(label)}</button>`;
}

function inspectCell({ textUrl, inspectUrl, inspectCode, mcpPrompt, targetUsesHash, inspectReason, instanceId }) {
  const explorer = `<a href="${esc(pageHref('explorer', instanceId))}">${t('Open in Finding Explorer')}</a> <span class="bug-meta">${t('Region, element and component context in one view')}</span>`;
  if (!inspectUrl && !textUrl) {
    return `<div><dt>${t('Inspect')}</dt><dd><span class="bug-meta">${esc(t('Live highlighting is unavailable.') + ' ' + inspectUnavailableText(inspectReason))} <a href="#live-inspect-help">${t('About live inspection')}</a></span><br>${explorer}</dd></div>`;
  }
  const text = textUrl
    ? `<a href="${esc(textUrl)}" target="_blank" rel="noopener">${t('Highlight text on site')}</a> <span class="bug-meta">${t('No install needed. Highlights the recorded text, but does not open the VITAL panel.')}</span><br>`
    : '';
  const live = inspectUrl
    ? `<a href="${esc(inspectUrl)}" target="_blank" rel="noopener" class="inspect-open">${t('Highlight on site')}</a> <span class="bug-meta">${t('Opens the page first. Then click the VITAL Inspect bookmark. Install it once at the top of this page.')} <a href="#live-inspect-help">${t('Install VITAL Inspect')}</a>.</span><br>`
    : '';
  const hashNote = targetUsesHash
    ? `<span class="bug-meta">${t('This page already uses a URL fragment. If it uses hash routing, copy the inspection code and paste it when the bookmarklet asks.')}</span><br>`
    : '';
  const code = inspectCode
    ? `<button type="button" class="inspect-copy" data-inspect-code="${esc(inspectCode)}" hidden>${t('Copy inspection code')}</button>`
    : '';
  const mcp = mcpPrompt
    ? `<button type="button" class="mcp-copy" data-mcp-prompt="${esc(mcpPrompt)}" hidden>${t('Copy Playwright MCP prompt')}</button> <span class="bug-meta mcp-only">${t('Chrome or Edge with the Playwright browser extension only.')}</span>`
    : '';
  return `<div><dt>${t('Inspect')}</dt><dd>${text}${live}${hashNote}<details class="inspect-more"><summary>${t('More inspection options')}</summary>
<p class="meta">${t('Use a copied code when the bookmarklet is missing, out of date or blocked. A missing highlight means the occurrence is unverified, not fixed.')}</p>
${code}
${mcp}
<p class="meta"><a href="#live-inspect-help">${t('Install or troubleshoot VITAL Inspect')}</a></p>
</details>${explorer}</dd></div>`;
}

function bugReportsSection(target, summary, bugs, csvBugsHref = null, reporting = {}, excludePatterns = []) {
  const filteredBugs = filterBugsByExclusion(bugs, excludePatterns);
  const laneRank = (b) => {
    if (b.obligation === 'required' && b.handling === 'report') return 0;
    if (b.handling === 'review') return 1;
    if (b.obligation === 'aspirational' && b.handling === 'report') return 2;
    if (b.obligation === 'advisory' && b.handling === 'report') return 3;
    return 4;
  };
  const view = prioritizeAccessibilityBugs(
    summary,
    [...filteredBugs].sort((a, b) => laneRank(a) - laneRank(b)),
    { keyPages: reporting.keyPages ?? [], reporting }
  );
  const ordered = view.bugs;
  const findingReporting = buildFindingReporting(ordered, { denyParams: target.api_redact_params ?? [], summary });
  if (!ordered || ordered.length === 0) {
    return `<section aria-labelledby="h-bugs">
${heading('h-bugs', t('Bug reports'))}
<p>${t('No accessibility findings to report this week.')}</p>
<p class="note">${t('This is not evidence of conformance. Automated tools detect only a subset of barriers, and a clean scan can give false assurance.')}</p>
${falsePositiveHelp()}
</section>`;
  }
  const sevCount = ordered.reduce((m, b) => ((m[b.severity] = (m[b.severity] ?? 0) + 1), m), {});
  const SEV_LABEL = { Critical: t('critical'), Serious: t('serious'), Moderate: t('moderate'), Minor: t('minor') };
  const sevSummary = ['Critical', 'Serious', 'Moderate', 'Minor']
    .filter((s) => sevCount[s])
    .map((s) => `${sevCount[s]} ${SEV_LABEL[s]}`)
    .join(', ');
  const dupCount = ordered.filter((b) => b.possible_duplicate_of).length;
  const catCounts = ordered.reduce((m, b) => ((m[b.wcag_category ?? 'Undetermined'] = (m[b.wcag_category ?? 'Undetermined'] ?? 0) + 1), m), {});
  const catOrder = ['WCAG 2.0 A', 'WCAG 2.0 AA', 'WCAG 2.1 A', 'WCAG 2.1 AA', 'WCAG 2.2 A', 'WCAG 2.2 AA', 'WCAG 2.x AAA', 'Best Practice', 'Undetermined'];
  const catSummary = catOrder.filter((c) => catCounts[c]).map((c) => `${catCounts[c]} ${t(c)}`).join(', ');

  // Cap how many findings render in full (issue: on large gov sites the page
  // rendered *every* finding — description, steps, snippet, up to 25 page links,
  // triage form — producing a multi-MB DOM that janks on filter. max_html_issues
  // was defined but never applied.) `ordered` is already sorted by priority, so
  // the top N render in full and the lower-priority tail is summarised compactly.
  // <=0 means "no cap" (disable). The CSV/JSON downloads still carry every
  // finding in full, and the viewer exclusion + downloads are unaffected.
  const maxHtml = Number(view.reporting?.max_html_issues) || 0;
  const fullCount = maxHtml > 0 ? maxHtml : ordered.length;
  const fullBugs = ordered.slice(0, fullCount);
  const overflowBugs = ordered.slice(fullCount);
  const fullVisibleCount = fullBugs.filter((b) => b.default_visible).length;
  const fullSevCount = fullBugs.reduce((m, b) => ((m[b.severity] = (m[b.severity] ?? 0) + 1), m), {});
  const fullCatCount = fullBugs.reduce((m, b) => ((m[b.wcag_category ?? 'Undetermined'] = (m[b.wcag_category ?? 'Undetermined'] ?? 0) + 1), m), {});

  const laneMeta = (b) => {
    if (b.obligation === 'required' && b.handling === 'report') {
      return {
        key: 'required-report',
        heading: t('Standards and policy requirements'),
        desc: t('Automated findings related to applicable requirements. These are indicators to prioritize, not by themselves a full conformance determination.'),
      };
    }
    if (b.handling === 'review') {
      return {
        key: 'verification',
        heading: t('Findings needing review'),
        desc: t('These findings need manual verification before they can be treated as confirmed failures. Obligation remains visible for each finding.'),
      };
    }
    if (b.obligation === 'aspirational' && b.handling === 'report') {
      return {
        key: 'aspirational',
        heading: t('Aspirational improvements'),
        desc: t('WCAG AAA findings under the configured conformance target. These are recognized stretch goals, visible for prioritization, and non-blocking by default. A project may elevate a specific criterion to required.'),
      };
    }
    if (b.obligation === 'advisory' && b.handling === 'report') {
      return {
        key: 'advisory',
        heading: t('Advisory best practices'),
        desc: t('Best-practice findings outside the configured WCAG conformance target and not a declared stretch goal. They can improve accessibility and user experience but are non-blocking by default.'),
      };
    }
    return {
      key: 'other',
      heading: t('Other findings'),
      desc: t('Findings that do not fit the standard reporting lanes.'),
    };
  };

    const renderBug = (rawBug) => {
      const b = sanitizeBugEvidence(rawBug, { denyParams: target.api_redact_params ?? [] });
      const evidenceReport = findingReporting.byFindingId.get(b.pattern_id);
      const representative = evidenceReport.representative_evidence[0];
      const wcagDetail = b.wcag_sc
        ? `${esc(b.wcag_sc)} ${esc(b.wcag_name)} (${t('Level @level, WCAG @version', { '@level': esc(b.wcag_level), '@version': esc(b.wcag_version ?? '2.x') })})`
        : b.wcag_category === 'Best Practice' ? t('Best Practice — not a WCAG requirement') : t('undetermined');
      const ruleLabel = b.rule_label && b.rule_label !== b.rule_id
        ? `${esc(b.rule_label)} <span class="bug-meta">[${esc(b.rule_id)}]</span>`
        : esc(b.rule_id);
      const ruleLink = b.rule_url
        ? `<a href="${esc(b.rule_url)}">${esc(b.tool)} — ${ruleLabel}</a>`
        : `${esc(b.tool)} — ${ruleLabel}`;
      const dupNote = b.possible_duplicate_of
        ? `<div><dt>${t('Confirmed duplicate')}</dt><dd>${t('Both findings share ACT Rule @act and matching element evidence. The original observation is retained.', { '@act': esc(b.possible_duplicate_act_rule) })} <code>${esc(b.possible_duplicate_of)}</code> (${t('pattern')} <code>${esc(b.possible_duplicate_pattern)}</code>).</dd></div>`
        : '';
      const correlationLabels = {
        confirmed_duplicate: t('Confirmed duplicate'),
        related: t('Related'),
        uncertain: `${t('Uncertain')} (${t('possible duplicate')})`,
        independent: t('Independent'),
      };
      const correlationText = {
        confirmed_duplicate: t('Same ACT Rule and matching element evidence. Both findings remain available.'),
        related: t('Evidence links these findings, but does not confirm the full aggregate is a duplicate. Keep both findings.'),
        uncertain: t('Some evidence overlaps, but it does not identify a unique matching element. Keep both findings.'),
        independent: t('The sampled targets differ and show no shared component evidence.'),
      };
      const actStatusLabels = {
        Approved: t('Approved'),
        Proposed: t('Proposed'),
        Unknown: t('Unknown'),
      };
      const actRuleLabels = (rules) => rules?.length
        ? rules.map((rule) => `${rule.id} (${actStatusLabels[rule.status] ?? actStatusLabels.Unknown})`).join(', ')
        : t('No ACT mapping');
      const correlationNote = b.cross_engine_correlations?.length
        ? `<div><dt>${t('Cross-engine correlations')}</dt><dd><ul>${b.cross_engine_correlations.map((c) => {
          const confirmedSamples = (c.evidence?.observation_pairs ?? []).filter((pair) => pair.status === 'confirmed_duplicate').length;
          const sampleNote = confirmedSamples
            ? `<p class="bug-meta">${t('@n sampled observation pair(s) match the same element and ACT Rule. This does not confirm the full aggregate.', { '@n': confirmedSamples })}</p>`
            : '';
          return `<li><strong>${esc(correlationLabels[c.status] ?? t('Unclassified'))}</strong> — <code>${esc(c.peer_instance_id)}</code> (${t('Pattern ID')} <code>${esc(c.peer_pattern_id)}</code>): ${correlationText[c.status] ?? t('Relationship not classified.')}<p class="bug-meta">${t('ACT mappings: this rule @own; paired rule @peer.', { '@own': esc(actRuleLabels(c.own_act_rules)), '@peer': esc(actRuleLabels(c.peer_act_rules)) })}</p>${sampleNote}</li>`;
        }).join('')}</ul></dd></div>`
        : '';
      const scope = b.component_scope;
      const inspectUrl = inspectUrlFor(b);
      const inspectCode = inspectCodeFor(b);
      const textUrl = textFragmentUrl(b);
      const inspectReason = inspectUnavailableReason(b);
      const mcpPrompt = mcpInvestigationPrompt(b);
      const targetUsesHash = (() => { try { return Boolean(new URL(b.url).hash); } catch (error) { return false; } })();
      const componentScopeNote = scope
        ? `<div><dt>${t('Component scope')}</dt><dd>${esc(scopeClassLabel(scope.classification))}${scope.component_label ? ` — ${esc(scope.component_label)} (${esc(scopeConfidenceLabel(scope.confidence))})` : ''}. ${t('@in of @total stored example(s) are inside the component; @out outside, @und undetermined. Sample-based: not every instance is inspected.', { '@in': scope.examples_in_component, '@total': scope.examples_total, '@out': scope.examples_outside_component, '@und': scope.examples_undetermined })}</dd></div>`
        : '';
      return `<details data-bug-id="${esc(b.instance_id)}" class="bug sev-${esc(b.severity.toLowerCase())}${b.possible_duplicate_of ? ' possible-dup' : ''}" data-severity="${esc(b.severity)}" data-category="${esc(b.wcag_category ?? 'Undetermined')}" data-obligation="${esc(b.obligation ?? '')}" data-handling="${esc(b.handling ?? '')}" data-default-visible="${b.default_visible ? '1' : '0'}" data-priority-tier="${esc(String(b.priority_tier ?? 5))}" data-example-url="${esc(b.url)}"${b.component_scope ? ` data-page-specific="${scopeViewsFor(b).pageSpecific ? '1' : '0'}" data-shared-component="${scopeViewsFor(b).sharedComponent ? '1' : '0'}"` : ''}${b.possible_duplicate_of ? ' data-duplicate="1"' : ''}${b.priority_key_page ? ' data-key-page="1"' : ''} data-triage="" data-excluded="">
<summary id="${esc(b.instance_id)}">
${b.finding_ref ? `<span id="${esc(b.finding_ref)}" class="visually-hidden"></span>` : ''}<a href="#${esc(b.instance_id)}" class="bug-permalink"><span aria-hidden="true">#</span><span class="visually-hidden">${t('Link to this finding')}</span></a> <span class="sev-badge">${esc(t(b.severity))}</span> <span class="engine-badge" data-engine="${esc(b.engine_key)}">${esc(b.engine_key === 'axe-core' ? 'axe' : b.engine_key)}</span> <span class="rule-badge">${esc(b.rule_id)}</span> ${b.wcag_category ? `<span class="wcag-badge"${b.wcag_category === 'Best Practice' ? ' data-cat="best-practice"' : ''}>${esc(t(b.wcag_category))}</span> ` : ''}${esc(b.summary)}
<span class="bug-meta">${t('@pages/@total pages · @instances instances', { '@pages': b.frequency.pages_affected, '@total': b.frequency.total_pages_scanned, '@instances': b.frequency.instances })}${b.possible_duplicate_of ? ' · ' + t('confirmed duplicate') : ''}</span>${b.likely_source && b.likely_source !== 'unknown' ? ` <span class="source-badge source-${esc(b.likely_source)}">${t('Likely @source', { '@source': t(b.likely_source) })}</span>` : ''}<span class="triage-badge" data-triage-id="${esc(b.instance_id)}" hidden></span></summary>
<p class="meta automated-caution">${t('Automated finding — unverified. False positives and false assurance are possible; confirm before treating it as a defect.')} <a href="#false-positive-help">${t('False positives and false assurance')}</a></p>
<dl class="bug-fields">
  <div><dt>${t('Bug ID')}</dt><dd><code>${esc(b.instance_id)}</code></dd></div>
  ${b.occurrence_id ? `<div><dt>${t('Evidence occurrence')}</dt><dd><code>${esc(b.occurrence_id)}</code>${b.observation_id ? ` · <code>${esc(b.observation_id)}</code>` : ''} <span class="bug-meta">${esc(b.occurrence_selection ?? '')} · ${esc(b.observation?.scanned_at ?? '')}${b.observation?.engine_version ? ` · ${esc(b.observation.engine_version)}` : ''}${b.observation?.consent_state ? ` · ${esc(b.observation.consent_state)}` : ''}</span></dd></div>` : ''}
  ${b.finding_ref ? `<div><dt>${t('Stable reference')}</dt><dd><code>${esc(b.finding_ref)}</code> <span class="bug-meta">${t('Content-independent link target for this rule finding.')}</span></dd></div>` : ''}
  ${inspectCell({ textUrl, inspectUrl, inspectCode, mcpPrompt, targetUsesHash, inspectReason, instanceId: b.instance_id })}
  <div><dt>${t('Pattern ID')}</dt><dd><code>${esc(b.pattern_id)}</code></dd></div>
  <div><dt>${t('Combined ID')}</dt><dd><code>${esc(b.instance_id)}</code> ${t('(pattern <code>@pattern</code>) — use this format in JIRA/spreadsheets to filter by instance or pattern', { '@pattern': esc(b.pattern_id) })}</dd></div>
  <div><dt>${t('WCAG category')}</dt><dd>${t(b.wcag_category ?? 'Undetermined')}</dd></div>
  <div><dt>${t('Requirement')}</dt><dd>${requirementCell(b)}</dd></div>
  ${b.arrm?.roles?.length ? `<div><dt>${t('ARRM roles')}</dt><dd>${b.arrm.roles.map((role) => `<span class="badge">${esc(role)}</span>`).join(' ')} <span class="bug-meta">${t('Mapped by WCAG SC to typical ARRM responsibilities; not an ownership assignment for this finding.')}</span>${b.arrm.tasks?.length ? `<details><summary>${t('ARRM tasks (@n)', { '@n': b.arrm.tasks.length })}</summary><ul>${b.arrm.tasks.map((task) => `<li><code>${esc(task.id)}</code> ${esc(task.task)}${task.primary?.length ? ` — ${esc(task.primary.join(', '))}` : ''}</li>`).join('')}</ul></details>` : ''}</dd></div>` : ''}
  <div><dt>${t('Obligation')}</dt><dd>${esc(b.obligation ?? 'unmapped')}</dd></div>
  <div><dt>${t('Handling')}</dt><dd>${esc(b.handling ?? 'review')}</dd></div>
  <div><dt>${t('Manual validation')}</dt><dd>${t('Not reviewed.')}${(b.manual_validation?.prompts ?? []).length ? `<ul class="manual-validation">${b.manual_validation.prompts.map((prompt) => `<li>${esc(prompt)}</li>`).join('')}</ul>` : ''}<span class="bug-meta">${esc(b.manual_validation?.environment_note ?? '')} ${esc(b.manual_validation?.false_positive_check ?? '')} ${t('Automated evidence: open this finding in the Explorer to download a blank review record for the reviewer and testing environment.')}</span></dd></div>
  <div><dt>${t('WCAG SC')}</dt><dd>${wcagDetail}</dd></div>
  <div><dt>${t('Rule')}</dt><dd>${ruleLink}</dd></div>
  <div><dt>${t('Engine impact')}</dt><dd>${esc(evidenceReport.engine_severity ?? t('Not supplied by the engine'))}</dd></div>
  <div><dt>${t('Reporting severity')}</dt><dd>${esc(t(b.severity))}</dd></div>
  <div><dt>${t('Remediation priority score')}</dt><dd>${nf(evidenceReport.remediation_priority.score)}. ${t('Used for ordering, not engine severity or a count of fixes.')}</dd></div>
  <div><dt>${t('ACT mappings')}</dt><dd>${esc(actRuleLabels(evidenceReport.act_rules))}</dd></div>
  <div><dt>${t('Remediation group')}</dt><dd><code>${esc(evidenceReport.remediation_group_id)}</code>. ${t('Number of fixes and code ownership are not established.')}</dd></div>
  <div><dt>${t('Example URL')}</dt><dd><a href="${esc(b.url)}">${esc(b.url)}</a> ${copyTextButton(t('Copy page URL'), b.url)}</dd></div>
  ${representative?.selector ? `<div><dt>${t('XPath / selector')}</dt><dd><code>${esc(representative.selector)}</code> ${copyTextButton(t('Copy selector'), representative.selector)}</dd></div>` : ''}
  ${b.first_seen ? `<div><dt>${t('History')}</dt><dd>${t('first seen @first, last seen @last (@n wk)', { '@first': esc(b.first_seen), '@last': esc(b.last_seen), '@n': b.weeks_seen })}</dd></div>` : ''}
  ${dupNote}
  ${correlationNote}
  ${componentScopeNote}
</dl>
${evidenceReport.representative_evidence.some((example) => example.html) ? `<p class="bug-label">${t('Representative evidence (sanitized; text and form values omitted)')}</p>${evidenceReport.representative_evidence.filter((example) => example.html).map((example) => `<pre><code>${esc(example.html)}</code></pre>${example.selector ? `<p><code>${esc(example.selector)}</code></p>` : ''}`).join('')}` : ''}
<p class="bug-label">${t('Description')}</p><p>${esc(b.description)}</p>
<p class="bug-label">${t('Steps to reproduce')}</p><ol>${b.steps_to_reproduce.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
<p class="bug-label">${t('Impact')}</p>
${b.impact?.groups?.length
        ? `<p>${esc(b.impact.summary)}</p><ul class="impact-groups">${b.impact.groups
            .map((g) => `<li><strong>${esc(g.group)}</strong> — ${t('@percent of population', { '@percent': esc(g.percent) })}${g.estimatedExcluded != null ? ` ${t('(~@n people/week potentially excluded)', { '@n': nf(g.estimatedExcluded) })}` : ''}</li>`)
            .join('')}</ul>`
        : `<p class="bug-placeholder">${esc(b.impact?.summary ?? t('Requires manual testing.'))}</p>`}
<p class="bug-label">${t('Affected pages')}</p>
<p>${t('@n distinct URL(s) in the stored evidence. Query variants remain distinct.', { '@n': evidenceReport.distinct_urls.observed_count })} ${evidenceReport.distinct_urls.complete ? t('The URL evidence is complete; the list below may be a sample.') : t('The URL list is incomplete; the sample is not the total page count.')}</p>
${evidenceReport.page_family ? `<p>${evidenceReport.page_family.all_urls_in_family ? t('All @n of these URLs belong to the declared page family "@label", counted as 1 declared implementation.', { '@n': evidenceReport.page_family.urls_in_family, '@label': esc(evidenceReport.page_family.label) }) : t('@n of the @total observed URLs belong to the declared page family "@label" (1 declared implementation).', { '@n': evidenceReport.page_family.urls_in_family, '@total': evidenceReport.page_family.urls_observed, '@label': esc(evidenceReport.page_family.label) })}</p>` : ''}
${affectedPagesBlock(b)}
<p class="bug-label">${t('Testing environment')}</p><p>${esc(b.testing_environment)}</p>
<p class="bug-label">${t('Suggested fix')}</p>${b.remediation_tip ? `<p><strong>${t('How to fix:')}</strong> ${esc(b.remediation_tip)}</p>` : ''}${b.tech_remediation_tip ? `<p class="tech-tip"><strong>${t('@tech tip:', { '@tech': esc(b.tech_name) })}</strong> ${esc(b.tech_remediation_tip)}</p>` : ''}<p>${esc(b.suggested_fix)}</p>
<div class="triage-block">
<label class="triage-label">${t('Triage status')}<select class="triage-status" data-triage-id="${esc(b.instance_id)}"><option value="">${t('— not reviewed —')}</option><option value="valid">${t('Valid')}</option><option value="false-positive">${t('False positive')}</option><option value="duplicate">${t('Duplicate')}</option><option value="wont-fix">${t("Won't fix")}</option><option value="deferred">${t('Deferred')}</option></select></label>
<label class="triage-label triage-notes-label">${t('Notes')}<textarea class="triage-notes" rows="2" placeholder="${esc(t('Add notes…'))}" data-triage-id="${esc(b.instance_id)}"></textarea></label>
</div>
</details>`;
    };

  const grouped = new Map();
  for (const b of fullBugs) {
    const lane = laneMeta(b);
    const entry = grouped.get(lane.key) ?? { lane, bugs: [] };
    entry.bugs.push(b);
    grouped.set(lane.key, entry);
  }

  const blocks = [...grouped.values()].map(({ lane, bugs: laneBugs }) => `
<section class="finding-lane" data-lane="${esc(lane.key)}">
  <h3>${esc(lane.heading)}</h3>
  <p class="meta">${esc(lane.desc)}</p>
  <div class="bug-list">${laneBugs.map(renderBug).join('\n')}</div>
</section>`).join('\n');

  // Progressive-enhancement filter. Without JS every bug is visible; the
  // script below reveals the controls and filters the <details> blocks by
  // their data-severity / data-category attributes.
  const sevPresent = ['Critical', 'Serious', 'Moderate', 'Minor'].filter((s) => fullSevCount[s]);
  const catPresent = catOrder.filter((c) => fullCatCount[c]);
  const sevOpts = sevPresent.map((s) => `<option value="${esc(s)}">${t(s)} (${fullSevCount[s]})</option>`).join('');
  const catOpts = catPresent.map((c) => `<option value="${esc(c)}">${t(c)} (${fullCatCount[c]})</option>`).join('');
  // Priority-URL checkbox only appears when this target has priority_urls /
  // priority_urls_file configured (reporting.keyPages, resolved in aggregate.js)
  // — most domains don't set one, so the control would otherwise be dead weight.
  const keyPageCount = fullBugs.filter((b) => b.priority_key_page).length;
  const keyPageFilter = keyPageCount > 0
    ? `<label class="bug-filter-check"><input type="checkbox" id="filter-key-page"> ${t('Priority URLs only')} (${keyPageCount})</label>\n`
    : '';
  const scopeFilter = ordered.some((b) => b.component_scope)
    ? `<label>${t('Scope of analysis')} <select id="filter-scope"><option value="">${t('Full-page findings')}</option><option value="page-specific">${t('Page-specific findings')}</option><option value="shared-component">${t('Shared-component findings')}</option></select></label>\n`
    : '';
  const filterBar = `<form class="bug-filter" hidden aria-label="${esc(t('Filter bug reports'))}" data-total="${fullBugs.length}" data-prioritized="${fullVisibleCount}">
<div class="bug-filter-row">
<label class="bug-filter-check"><input type="checkbox" id="filter-all"> ${t('Show everything')}</label>
<label>${t('Severity')} <select id="filter-sev"><option value="">${t('All severities')}</option>${sevOpts}</select></label>
<label>${t('WCAG category')} <select id="filter-cat"><option value="">${t('All categories')}</option>${catOpts}</select></label>
${scopeFilter}<label>${t('Triage')} <select id="filter-triage"><option value="">${t('All statuses')}</option><option value="__none__">${t('Not reviewed')}</option><option value="valid">${t('Valid')}</option><option value="false-positive">${t('False positive')}</option><option value="duplicate">${t('Duplicate')}</option><option value="wont-fix">${t("Won't fix")}</option><option value="deferred">${t('Deferred')}</option></select></label>
<label class="bug-filter-check"><input type="checkbox" id="filter-dup"> ${t('Hide confirmed duplicates')}</label>
${keyPageFilter}<button type="button" id="filter-reset">${t('Reset')}</button>
</div>
<p class="bug-filter-count" aria-live="polite" id="filter-count">${t('Showing @count prioritized issue type(s) out of @total.', { '@count': fullVisibleCount, '@total': fullBugs.length })}</p>
</form>`;

  const csvLink = csvBugsHref ? ` · <a href="${esc(csvBugsHref)}">${t('CSV (all findings)')}</a>` : '';
  const hiddenCount = fullBugs.length - fullVisibleCount;
  const priorityLine = overflowBugs.length > 0
    ? `<p class="note">${t('The @shown highest-priority findings are shown in full; @overflow more lower-priority finding(s) are summarised at the end of the page, and every finding is in the CSV/JSON downloads.', { '@shown': fullBugs.length, '@overflow': overflowBugs.length })}</p>`
    : hiddenCount > 0
      ? `<p class="note">${t('Default view shows @count prioritized issue type(s); @hidden more are available if you switch to "Show everything".', { '@count': fullVisibleCount, '@hidden': hiddenCount })}</p>`
      : `<p class="note">${t('All findings fit within the prioritized view this week.')}</p>`;
  const dupLine = dupCount > 0
    ? `<p class="note">${t('@n finding(s) are confirmed duplicates: both engines map to the same ACT Rule and the sampled element evidence matches. Related or uncertain findings remain separate. Filter the CSV by <code>possible_duplicate_of</code> to see these.', { '@n': dupCount })}</p>`
    : '';
  const suppression = reporting.policySummary ?? null;
  const suppressionBlock = suppression && suppression.patterns > 0
    ? `<section class="finding-lane" data-lane="suppressed"><details class="suppression-disclosure"><summary>${t('Approved suppressions')} (${suppression.patterns})</summary>
<p class="meta">${t('@patterns suppressed pattern(s), @pages affected pages, @occurrences suppressed occurrences. Suppression is not resolution: each entry below is retained and excluded only from the lanes above, under the scoped, dated exception recorded here.', {
      '@patterns': suppression.patterns,
      '@pages': suppression.pages,
      '@occurrences': suppression.occurrences,
    })}</p>
<table>
<thead><tr><th>${t('Pattern')}</th><th>${t('Rule')}</th><th>${t('Reason')}</th><th>${t('Evidence')}</th><th>${t('Owner')}</th><th>${t('Expires')}</th><th class="num">${t('Occurrences')}</th></tr></thead>
<tbody>${(suppression.entries ?? []).map((s) => `<tr>
  <td><code>${esc(s.pattern_id)}</code></td>
  <td>${esc(s.engine_key)}:${esc(s.rule_id)}</td>
  <td>${esc(s.reason ?? '')}</td>
  <td>${(s.evidence ?? []).map((e) => `<a href="${esc(e)}">${esc(e)}</a>`).join('<br>')}</td>
  <td>${esc(s.owner ?? '')}</td>
  <td>${esc(s.expires ?? '')}</td>
  <td class="num">${nf(s.occurrences ?? 0)}</td>
</tr>`).join('')}</tbody>
</table>
</details></section>`
    : '';
  const exclusionBanner = formatExclusionBanner(excludePatterns);

  return `<section aria-labelledby="h-bugs">
${heading('h-bugs', t('Bug reports'))}
${exclusionBanner}
${exclusionBox(target, { bugsJson: reporting.bugsJson ?? 'bugs.json' })}
<div id="exclude-banner" class="exclusion-banner" role="status" hidden></div>
<p class="meta">${t('@count issue type(s) are shown by default out of @total total. Prioritized by severity, key pages, WCAG level, and prevalence; use the toggle to show everything.', { '@count': fullVisibleCount, '@total': ordered.length })}</p>
  <p class="meta">${t('Overall severity mix: @sev. By WCAG category: @cat. Ordered by severity, key-page impact, WCAG level, and prevalence. Following <a href="https://mgifford.github.io/ACCESSIBILITY.md/examples/ACCESSIBILITY_BUG_REPORTING_BEST_PRACTICES.html">accessibility bug-reporting best practices</a>.', { '@sev': esc(sevSummary), '@cat': esc(catSummary) })}
${t('Download:')} <a href="bugs.md">${t('Markdown')}</a> · <a href="${esc(reporting.bugsJson ?? 'bugs.json')}">${t('JSON (full archive)')}</a> · <a href="${esc(reporting.aiJson ?? 'ai-findings.json')}">${t('JSON (AI diagnostic)')}</a>${csvLink}${reporting.priorityPagesCsv ? ` · <a href="${esc(reporting.priorityPagesCsv)}">${t('Priority pages CSV')}</a>` : ''}${reporting.priorityPagesJson ? ` · <a href="${esc(reporting.priorityPagesJson)}">${t('Priority pages JSON')}</a>` : ''}.</p>
<p class="note">${t('Automated testing does not establish full WCAG conformance. Findings in the verification lane require manual testing before they are treated as confirmed failures.')}</p>
${falsePositiveHelp()}
<p class="note">${t('@observations engine finding(s), @groups remediation group(s). Only complete confirmed duplicates share a group. Related and possible duplicates remain separate. The number of fixes is unknown.', { '@observations': findingReporting.summary.engine_finding_count, '@groups': findingReporting.summary.remediation_group_count })}</p>
${priorityLine}
${dupLine}
${suppressionBlock}
${scopeOfAnalysisBlock(summary, ordered)}
<div class="triage-io" hidden id="triage-io">
<span class="triage-io-label">${t('Triage decisions:')}</span>
<button type="button" id="triage-export" class="triage-btn">${t('Export (.json)')}</button>
<label class="triage-btn triage-import-label"><input type="file" id="triage-import" accept=".json" style="display:none">${t('Import (.json)')}</label>
<span id="triage-io-status" class="triage-io-status" aria-live="polite"></span>
</div>
<p class="bug-meta">${t('Triage status and notes are stored only in this browser. They do not change the published report or VITAL data; use the Finding Explorer manual review record for a portable record.')}</p>
${filterBar}
<div class="bug-list">${blocks}</div>
<p class="bug-filter-empty" hidden>${t('No issues match the current filters.')} <button type="button" id="filter-reset-2">${t('Clear filters')}</button></p>
${overflowFindings(overflowBugs, csvBugsHref)}
${bugFilterScript()}
${triageScript()}
${exclusionFilterScript()}
${bugDeepLinkScript()}
</section>`;
}

// Deep-linking (issue #178): a URL fragment naming a finding's permalink
// (id lives on the <summary>, not the <details>, so the browser's native
// scroll-into-view targets the clickable control screen readers announce)
// should expand its <details>, scroll it into view, move focus to the
// summary, and highlight it. Re-runs on hashchange so in-page navigation
// between findings keeps working, and clears the previous highlight.
function bugDeepLinkScript() {
  return `<script>
(function () {
  'use strict';
  function goToTarget() {
    var prev = document.querySelector('.target-bug');
    if (prev) prev.classList.remove('target-bug');
    var hash = window.location.hash.slice(1);
    if (!hash) return;
    var target = document.getElementById(hash);
    if (!target) return;
    var details = target.closest('details');
    if (!details) return;
    if (target.tagName === 'SUMMARY') {
      // A link to a finding outside the default view (best practice, or few
      // pages) would land on nothing, so switch to "Show everything" first.
      var all = document.getElementById('filter-all');
      if (details.hidden && details.getAttribute('data-excluded') !== '1' && all && !all.checked && window.__vitalApplyFilter) {
        all.checked = true;
        window.__vitalApplyFilter();
      }
    } else if (target.tagName !== 'TR') {
      return;
    }
    details.open = true;
    target.classList.add('target-bug');
    target.scrollIntoView();
    target.focus();
  }
  window.addEventListener('hashchange', goToTarget);
  // A permalink click when the URL hash is already this finding's id (e.g.
  // clicking it a second time, or the browser not firing hashchange because
  // the hash string is unchanged) wouldn't otherwise re-run goToTarget.
  document.querySelectorAll('.bug-permalink').forEach(function (a) {
    a.addEventListener('click', function () { setTimeout(goToTarget, 0); });
  });
  goToTarget();
})();
</script>`;
}

/**
 * Compact, collapsed summary of the lower-priority findings that are NOT
 * rendered in full (issue: keep the DOM small on large sites). One light row
 * each — severity, summary, pages, rule — no page lists, snippets, or triage.
 * Every finding's full detail is still in the CSV/JSON downloads.
 */
function overflowFindings(overflowBugs, csvBugsHref) {
  if (!overflowBugs || overflowBugs.length === 0) return '';
  const rows = overflowBugs.map((b) => `<tr id="${esc(b.instance_id)}" tabindex="-1">
<td><span class="sev-badge">${esc(t(b.severity))}</span></td>
<td>${b.rule_url ? `<a href="${esc(b.rule_url)}">${esc(b.summary)}</a>` : esc(b.summary)} <span class="bug-meta">[${esc(b.rule_id)}]</span></td>
<td>${b.wcag_category ? esc(t(b.wcag_category)) : ''}</td>
<td class="num">${b.frequency.pages_affected}</td>
</tr>`).join('\n');
  const csvNote = csvBugsHref
    ? t('Full detail — steps, affected pages, snippets — for these and every finding is in the <a href="@csv">CSV</a>.', { '@csv': esc(csvBugsHref) })
    : t('Full detail — steps, affected pages, snippets — for these and every finding is in the downloads above.');
  return `<details class="overflow-findings">
<summary>${t('@n more lower-priority finding(s) — summary only', { '@n': overflowBugs.length })}</summary>
<p class="note">${csvNote}</p>
<table>
<thead><tr><th scope="col">${t('Severity')}</th><th scope="col">${t('Finding')}</th><th scope="col">${t('WCAG category')}</th><th scope="col" class="num">${t('Pages')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</details>`;
}

// Progressive-enhancement triage UI. Adds a status dropdown and notes field
// to each bug (persisted in localStorage by instance_id) plus an export/import
// toolbar so triage decisions can be shared between team members.
// No-JS: fields render but don't persist; toolbar stays hidden.
function triageScript() {
  return `<script>
(function () {
  'use strict';
  var KEY = 'vital-triage:';
  var LABELS = { valid: ${JSON.stringify(t('Valid'))}, 'false-positive': ${JSON.stringify(t('False positive'))}, duplicate: ${JSON.stringify(t('Duplicate'))}, 'wont-fix': ${JSON.stringify(t("Won't fix"))}, deferred: ${JSON.stringify(t('Deferred'))} };
  function load(id) {
    try { var r = localStorage.getItem(KEY + id); return r ? JSON.parse(r) : {}; } catch (e) { return {}; }
  }
  function save(id, d) {
    try { localStorage.setItem(KEY + id, JSON.stringify(d)); } catch (e) {}
  }
  function updateBadge(id, status) {
    var badge = document.querySelector('.triage-badge[data-triage-id="' + id + '"]');
    if (!badge) return;
    if (status && LABELS[status]) {
      badge.textContent = LABELS[status];
      badge.setAttribute('data-status', status);
      badge.hidden = false;
    } else {
      badge.textContent = '';
      badge.removeAttribute('data-status');
      badge.hidden = true;
    }
  }
  function updateBugTriage(id, status) {
    var bug = document.querySelector('.bug[data-bug-id="' + id + '"]');
    if (bug) bug.setAttribute('data-triage', status || '');
  }
  // Restore saved triage state on page load.
  document.querySelectorAll('.triage-status').forEach(function (sel) {
    var id = sel.getAttribute('data-triage-id');
    var d = load(id);
    if (d.status) { sel.value = d.status; updateBadge(id, d.status); updateBugTriage(id, d.status); }
    sel.addEventListener('change', function () {
      var cur = load(id); cur.status = sel.value; save(id, cur);
      updateBadge(id, sel.value); updateBugTriage(id, sel.value);
      if (window.__vitalApplyFilter) window.__vitalApplyFilter();
    });
  });
  // After all state is restored, reapply the filter so any active triage filter reflects restored state.
  if (window.__vitalApplyFilter) window.__vitalApplyFilter();
  document.querySelectorAll('.triage-notes').forEach(function (ta) {
    var id = ta.getAttribute('data-triage-id');
    var d = load(id);
    if (d.notes) ta.value = d.notes;
    ta.addEventListener('input', function () { var cur = load(id); cur.notes = ta.value; save(id, cur); });
  });
  // Export / Import toolbar — reveal only when JS is available.
  var ioBar = document.getElementById('triage-io');
  if (ioBar) ioBar.hidden = false;
  function setStatus(msg) {
    var el = document.getElementById('triage-io-status');
    if (!el) return;
    el.textContent = msg;
    setTimeout(function () { el.textContent = ''; }, 5000);
  }
  // Export: collect all vital-triage:* entries from localStorage → download JSON.
  var exportBtn = document.getElementById('triage-export');
  if (exportBtn) exportBtn.addEventListener('click', function () {
    var entries = {};
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.startsWith(KEY)) {
        try { entries[k.slice(KEY.length)] = JSON.parse(localStorage.getItem(k)); } catch (e) {}
      }
    }
    var count = Object.keys(entries).length;
    if (!count) { setStatus(${JSON.stringify(t('No triage decisions to export.'))}); return; }
    var payload = JSON.stringify({ version: 1, exported: new Date().toISOString(), entries: entries }, null, 2);
    var blob = new Blob([payload], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'vital-triage-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setStatus(${JSON.stringify(t('Exported @count decision(s).'))}.replace('@count', count));
  });
  // Import: read a previously exported JSON file and merge into localStorage,
  // then refresh any visible triage controls on this page.
  var importInput = document.getElementById('triage-import');
  if (importInput) importInput.addEventListener('change', function (e) {
    var file = e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var data = JSON.parse(ev.target.result);
        if (!data.entries || typeof data.entries !== 'object') throw new Error(${JSON.stringify(t('invalid format — missing entries object'))});
        var count = 0;
        for (var id in data.entries) {
          var entry = data.entries[id];
          if (!entry || typeof entry !== 'object') continue;
          save(id, entry);
          var sel = document.querySelector('.triage-status[data-triage-id="' + id + '"]');
          if (sel) { if (entry.status) sel.value = entry.status; updateBadge(id, entry.status || ''); updateBugTriage(id, entry.status || ''); }
          var ta = document.querySelector('.triage-notes[data-triage-id="' + id + '"]');
          if (ta && entry.notes != null) ta.value = entry.notes;
          count++;
        }
        if (window.__vitalApplyFilter) window.__vitalApplyFilter();
        setStatus(${JSON.stringify(t('Imported @count decision(s).'))}.replace('@count', count));
      } catch (err) { setStatus(${JSON.stringify(t('Import failed: @msg'))}.replace('@msg', err.message)); }
      e.target.value = ''; // allow re-importing the same file
    };
    reader.readAsText(file);
  });
})();
<\/script>`;
}

/**
 * Viewer URL-exclusion control (issue #209). A collapsed box letting a report
 * reader hide findings on pages they are not responsible for. The list is a
 * per-viewer, per-domain preference (localStorage['vital-exclude:<domain-key>'])
 * — it never re-runs a scan and is additive to the config `url_exclude_patterns`
 * baseline. Rendered `hidden`; exclusionFilterScript() reveals it, so with
 * JavaScript off the full report shows and the box does not. Reused verbatim on
 * the landing page (WP03). Export/import/share controls are added in WP04.
 */
function exclusionBox(target, { bugsJson = '' } = {}) {
  const key = esc(target?.key ?? '');
  // data-bugs-json (Accessibility page only) is the href the filtered-export
  // controls fetch and re-filter client-side (issue #209 Phase 2). Absent on the
  // landing page, so those controls never appear there.
  const bugsAttr = bugsJson ? ` data-bugs-json="${esc(bugsJson)}"` : '';
  return `<details class="exclude-box" id="exclude-box" hidden data-domain-key="${key}"${bugsAttr}>
<summary>${t('Exclude URLs from this report')} <span class="exclude-count" id="exclude-count" hidden></span></summary>
<div class="exclude-body">
<p class="note">${t('Hide findings on pages you are not responsible for — a section another team owns, or legacy pages out of contract. One pattern per line: a plain substring that matches anywhere in the URL (<code>/medicare/</code>, <code>.aspx</code>) or a slash-wrapped <code>/regex/</code> (<code>/medicare|medicaid/i</code>); <code>#</code> comments are ignored. A finding is hidden when every affected page matches; for findings with more than 25 pages this is judged by the listed sample. This only changes what this report shows in your browser — every page is still scanned, and your list is saved on this device.')}</p>
<label class="exclude-label" for="exclude-input">${t('Excluded URL patterns')}</label>
<textarea id="exclude-input" class="exclude-input" rows="5" spellcheck="false" aria-describedby="exclude-status"></textarea>
<div class="exclude-actions">
<button type="button" id="exclude-apply" class="triage-btn">${t('Apply')}</button>
<button type="button" id="exclude-clear" class="triage-btn">${t('Clear')}</button>
<button type="button" id="exclude-export" class="triage-btn">${t('Export (.json)')}</button>
<label class="triage-btn triage-import-label"><input type="file" id="exclude-import" accept=".json" style="display:none">${t('Import (.json)')}</label>
<button type="button" id="exclude-share" class="triage-btn">${t('Copy share payload')}</button>
<span id="exclude-status" class="triage-io-status" aria-live="polite"></span>
</div>
<div class="exclude-actions exclude-export-actions" id="exclude-export-actions" hidden>
<span class="exclude-label exclude-export-label">${t('Download this view')}</span>
<button type="button" id="exclude-dl-csv" class="triage-btn">${t('Filtered CSV')}</button>
<button type="button" id="exclude-dl-json" class="triage-btn">${t('Filtered JSON')}</button>
<span class="note exclude-export-note">${t('Findings scoped to your excluded URLs, matching this view (counts use the same up-to-25-page sample).')}</span>
</div>
</div>
</details>`;
}

// Progressive-enhancement client filter for the viewer exclusion list. Reads
// localStorage['vital-exclude:<domain-key>'], compiles each pattern (substring
// or /regex/, mirroring compileExclusionPattern), and on the accessibility page
// hides matching affected-page samples and whole findings — but only hides a
// finding when the DOM carries its COMPLETE affected-page list (data-complete=1)
// and every page is excluded, so a finding is never wrongly hidden on the basis
// of a truncated sample. Composes with the bug filter via data-excluded +
// window.__vitalApplyFilter. No-op when the box or the stored list is absent, so
// it is safe to include on any page (the landing page reuses it in WP03).

// Opt-in per target (issue #214 step 10). Registers three read-only tools —
// name/argument parity with the local MCP server's vital_get_project_context /
// vital_list_findings / vital_get_finding_context (mcp/tools/*.js) — with an
// in-page WebMCP agent, sourced from this domain's own same-origin /api/v1/
// data. Feature-detects navigator.modelContext || document.modelContext
// (the WebMCP proposal has not settled which object owns it as of
// implementation time — checking both costs nothing and matches the
// practice of mgifford/wsg-webmcp-experiment, an actively maintained
// sibling WebMCP demo; see https://github.com/webmachinelearning/webmcp)
// and is a complete no-op when neither is present or when the target
// hasn't opted in — emits zero bytes in that case (see the early return
// below), not just an inert script.
export function webmcpBridgeScript(target) {
  if (!target.webmcpEnabled) return '';
  return `<script>
(function () {
  'use strict';
  var modelContext = (typeof navigator !== 'undefined' && navigator.modelContext) || (typeof document !== 'undefined' && document.modelContext);
  if (!(modelContext && typeof modelContext.registerTool === 'function')) return;
  var DOMAIN = ${JSON.stringify(target.key)};
  var API_BASE = '/api/v1/';
  var SEVERITIES = ['Critical', 'Serious', 'Moderate', 'Minor'];
  var cache = {};
  function fetchJson(relPath) {
    if (!cache[relPath]) {
      cache[relPath] = fetch(API_BASE + relPath).then(function (r) {
        if (!r.ok) throw new Error('Vital API request failed: ' + relPath + ' returned HTTP ' + r.status);
        return r.json();
      });
    }
    return cache[relPath];
  }
  function snapshot() { return fetchJson(DOMAIN + '/snapshot.json'); }
  function findingsForWeek(week) {
    var weekPromise = week ? Promise.resolve(week) : snapshot().then(function (s) { return s.latest_week; });
    return weekPromise.then(function (resolvedWeek) {
      return fetchJson(DOMAIN + '/' + resolvedWeek + '/findings.json').then(function (doc) {
        return { week: resolvedWeek, doc: doc };
      });
    });
  }
  function toolResult(data) {
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }

  modelContext.registerTool({
    name: 'vital_get_project_context',
    description: 'Return the Vital Core domain and latest reporting week for the report page this tool was called from.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    readOnlyHint: true,
    execute: function () {
      return snapshot().then(function (s) {
        return toolResult({ domain: DOMAIN, latestWeek: s.latest_week, reportUrl: location.href });
      });
    }
  });

  modelContext.registerTool({
    name: 'vital_list_findings',
    description: 'List findings for this domain from the /api/v1/ findings feed, filtered and sorted by pages affected, not raw instance count.',
    inputSchema: {
      type: 'object',
      properties: {
        severity: { type: 'array', items: { type: 'string', enum: SEVERITIES } },
        min_pages_affected: { type: 'integer', minimum: 0 },
        rule_id: { type: 'string' },
        week: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 }
      },
      additionalProperties: false
    },
    readOnlyHint: true,
    execute: function (args) {
      args = args || {};
      return findingsForWeek(args.week).then(function (r) {
        var findings = r.doc.findings || [];
        if (args.severity && args.severity.length) {
          var wanted = {};
          args.severity.forEach(function (s) { wanted[s] = true; });
          findings = findings.filter(function (f) { return wanted[f.severity]; });
        }
        if (typeof args.min_pages_affected === 'number') {
          findings = findings.filter(function (f) { return f.pages_affected >= args.min_pages_affected; });
        }
        if (args.rule_id) {
          findings = findings.filter(function (f) { return f.rule_id === args.rule_id; });
        }
        findings = findings.slice().sort(function (a, b) { return b.pages_affected - a.pages_affected; });
        var totalMatched = findings.length;
        var limit = Math.min(args.limit || 50, 200);
        var truncated = totalMatched > limit;
        return toolResult({
          week: r.week,
          total_matched: totalMatched,
          returned: Math.min(totalMatched, limit),
          truncated: truncated,
          findings: findings.slice(0, limit)
        });
      });
    }
  });

  modelContext.registerTool({
    name: 'vital_get_finding_context',
    description: 'Return the full evidence record for one finding, verbatim, from the /api/v1/ findings feed, by finding_id.',
    inputSchema: {
      type: 'object',
      properties: { finding_id: { type: 'string' }, week: { type: 'string' } },
      required: ['finding_id'],
      additionalProperties: false
    },
    readOnlyHint: true,
    execute: function (args) {
      if (!args || !args.finding_id) throw new Error('vital_get_finding_context requires a "finding_id" string.');
      return findingsForWeek(args.week).then(function (r) {
        var matches = (r.doc.findings || []).filter(function (f) { return f.finding_id === args.finding_id; });
        if (!matches.length) {
          return toolResult({
            found: false,
            finding_id: args.finding_id,
            week: r.week,
            message: 'No finding "' + args.finding_id + '" in week ' + r.week + ' for domain "' + DOMAIN + '".'
          });
        }
        return toolResult({ found: true, week: r.week, finding: matches[0] });
      });
    }
  });
})();
</script>`;
}

function exclusionFilterScript() {
  return `<script>
(function () {
  'use strict';
  var box = document.getElementById('exclude-box');
  if (!box) return;
  var key = 'vital-exclude:' + (box.getAttribute('data-domain-key') || '');
  var input = document.getElementById('exclude-input');
  var status = document.getElementById('exclude-status');
  var banner = document.getElementById('exclude-banner');
  var countBadge = document.getElementById('exclude-count');
  var bugs = Array.prototype.slice.call(document.querySelectorAll('.bug-list .bug'));
  var hasFindings = bugs.length > 0;
  var bugsJsonHref = box.getAttribute('data-bugs-json') || '';
  var MSG_HIDDEN = ${JSON.stringify(t('Your exclusions hide @hidden finding(s).'))};
  var MSG_PARTIAL = ${JSON.stringify(t('@n more finding(s) have some affected pages hidden.'))};
  var MSG_VIEWALL = ${JSON.stringify(t('View everything'))};
  var MSG_SAMPLE = ${JSON.stringify(t('(@n matched on a sample — findings with more than 25 pages are judged by the pages listed here.)'))};
  var MSG_ONFINDINGS = ${JSON.stringify(t('@n exclusion pattern(s) active — they filter the findings on the Accessibility page.'))};
  var MSG_APPLIED = ${JSON.stringify(t('Applied @n exclusion pattern(s).'))};
  var MSG_CLEARED = ${JSON.stringify(t('Exclusions cleared.'))};
  var MSG_NONE = ${JSON.stringify(t('No exclusion patterns to export.'))};
  var MSG_EXPORTED = ${JSON.stringify(t('Exported @n exclusion pattern(s).'))};
  var MSG_COPIED = ${JSON.stringify(t('Share payload copied to the clipboard.'))};
  var MSG_COPYFAIL = ${JSON.stringify(t('Could not copy — your browser blocked clipboard access.'))};
  var MSG_IMPORTED = ${JSON.stringify(t('Imported @n exclusion pattern(s).'))};
  var MSG_MISMATCH = ${JSON.stringify(t('Note: this list was shared for @domain.'))};
  var MSG_IMPORTFAIL = ${JSON.stringify(t('Import failed: @msg'))};
  var MSG_NOTFILE = ${JSON.stringify(t('not a vital-exclude share file'))};
  var MSG_PREPARING = ${JSON.stringify(t('Preparing filtered download…'))};
  var MSG_DLDONE = ${JSON.stringify(t('Downloaded @n of @total finding(s), filtered to your exclusions.'))};
  var MSG_DLFAIL = ${JSON.stringify(t('Filtered download failed: @msg'))};
  function compile(p) {
    var m = /^\\/(.+)\\/([a-z]*)$/i.exec(p);
    if (m) { try { var re = new RegExp(m[1], m[2]); return function (u) { return re.test(u); }; } catch (e) {} }
    var needle = p.toLowerCase();
    return function (u) { return String(u).toLowerCase().indexOf(needle) !== -1; };
  }
  function parse(text) {
    return (text || '').split('\\n').map(function (l) { return l.trim(); })
      .filter(function (l) { return l && l.charAt(0) !== '#'; });
  }
  function loadRaw() { try { return localStorage.getItem(key) || ''; } catch (e) { return ''; } }
  function saveRaw(text) { try { if (text) localStorage.setItem(key, text); else localStorage.removeItem(key); } catch (e) {} }
  function pagesOf(bug) {
    var urls = [], ul = bug.querySelector('ul.affected');
    var ex = bug.getAttribute('data-example-url'); if (ex) urls.push(ex);
    if (ul) Array.prototype.forEach.call(ul.querySelectorAll('li a'), function (a) { urls.push(a.getAttribute('href')); });
    return { urls: urls, complete: !!(ul && ul.getAttribute('data-complete') === '1'), ul: ul };
  }
  function apply(patterns) {
    var matchers = patterns.map(compile);
    var hit = function (u) { return matchers.some(function (m) { return m(u); }); };
    var active = patterns.length > 0, hidden = 0, partial = 0, sampled = 0;
    bugs.forEach(function (bug) {
      var info = pagesOf(bug), anyMatch = false;
      if (info.ul) Array.prototype.forEach.call(info.ul.querySelectorAll('li'), function (li) {
        var a = li.querySelector('a'); var m = active && a && hit(a.getAttribute('href'));
        li.hidden = !!m; if (m) anyMatch = true;
      });
      // Hide the finding when every page we know about matches. For a finding
      // with >25 pages the DOM only carries a sample (data-complete=0), so this
      // is a sample-based decision — flagged in the banner — rather than proof
      // the whole finding is out of scope. Erring toward hiding is what makes
      // the control usable on large sites (a "view everything" reset is offered).
      var allExcluded = active && info.urls.length > 0 && info.urls.every(hit);
      bug.setAttribute('data-excluded', allExcluded ? '1' : '');
      if (allExcluded) { hidden++; if (!info.complete) sampled++; }
      else if (active && (anyMatch || info.urls.some(hit))) partial++;
    });
    if (banner) {
      if (active && hasFindings && (hidden || partial)) {
        var msg = MSG_HIDDEN.replace('@hidden', hidden);
        if (partial) msg += ' ' + MSG_PARTIAL.replace('@n', partial);
        if (sampled) msg += ' ' + MSG_SAMPLE.replace('@n', sampled);
        banner.innerHTML = '<p>\\u2298 ' + msg + ' <button type="button" class="linkish" id="exclude-viewall"></button></p>';
        var vb = document.getElementById('exclude-viewall');
        if (vb) { vb.textContent = MSG_VIEWALL; vb.addEventListener('click', function () { if (input) input.value = ''; saveRaw(''); apply([]); }); }
        banner.hidden = false;
      } else if (active && !hasFindings) {
        // Landing page (or any page without the findings list): the list is
        // stored and shared, but there is nothing here to hide — say where it applies.
        banner.innerHTML = '<p>\\u2298 ' + MSG_ONFINDINGS.replace('@n', patterns.length) + '</p>';
        banner.hidden = false;
      } else { banner.hidden = true; banner.innerHTML = ''; }
    }
    if (countBadge) {
      if (active) { countBadge.textContent = '(' + patterns.length + ')'; countBadge.hidden = false; }
      else { countBadge.textContent = ''; countBadge.hidden = true; }
    }
    // C-02: the headline score is never recomputed for a filtered subset; when
    // exclusions are active, reveal the note that says the score is whole-site.
    var scoreNote = document.getElementById('score-scope-note');
    if (scoreNote) scoreNote.hidden = !active;
    // Phase 2: filtered-download controls appear only with an active list and a
    // bugs.json to re-filter (Accessibility page only).
    var exportActions = document.getElementById('exclude-export-actions');
    if (exportActions) exportActions.hidden = !(active && bugsJsonHref);
    if (window.__vitalApplyFilter) window.__vitalApplyFilter();
  }
  function setStatus(msg) { if (!status) return; status.textContent = msg; setTimeout(function () { status.textContent = ''; }, 4000); }
  box.hidden = false;
  var initial = loadRaw();
  if (input) input.value = initial;
  apply(parse(initial));
  var applyBtn = document.getElementById('exclude-apply');
  if (applyBtn) applyBtn.addEventListener('click', function () {
    var text = input ? input.value : ''; saveRaw(text);
    var p = parse(text); apply(p); setStatus(MSG_APPLIED.replace('@n', p.length));
  });
  var clearBtn = document.getElementById('exclude-clear');
  if (clearBtn) clearBtn.addEventListener('click', function () {
    if (input) input.value = ''; saveRaw(''); apply([]); setStatus(MSG_CLEARED);
  });
  // Portability (WP04): export/import/copy the list as a small JSON payload
  // stamped with the domain key so a team can agree on one scope.
  var domain = box.getAttribute('data-domain-key') || '';
  function currentPatterns() { return parse(input ? input.value : loadRaw()); }
  function payload(pats, pretty) {
    return JSON.stringify({ type: 'vital-exclude', domain: domain, exported: new Date().toISOString(), patterns: pats }, null, pretty ? 2 : 0);
  }
  var exportBtn = document.getElementById('exclude-export');
  if (exportBtn) exportBtn.addEventListener('click', function () {
    var pats = currentPatterns();
    if (!pats.length) { setStatus(MSG_NONE); return; }
    var blob = new Blob([payload(pats, true)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = 'vital-exclude-' + (domain || 'domain') + '-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
    setStatus(MSG_EXPORTED.replace('@n', pats.length));
  });
  var shareBtn = document.getElementById('exclude-share');
  if (shareBtn) shareBtn.addEventListener('click', function () {
    var text = payload(currentPatterns(), false);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { setStatus(MSG_COPIED); }, function () { setStatus(MSG_COPYFAIL); });
    } else { setStatus(MSG_COPYFAIL); }
  });
  var importInput = document.getElementById('exclude-import');
  if (importInput) importInput.addEventListener('change', function (e) {
    var file = e.target.files[0]; if (!file) return;
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var data = JSON.parse(ev.target.result);
        if (!data || data.type !== 'vital-exclude' || !Array.isArray(data.patterns)) throw new Error(MSG_NOTFILE);
        var pats = data.patterns.map(String).map(function (s) { return s.trim(); }).filter(Boolean);
        var text = pats.join('\\n');
        if (input) input.value = text;
        saveRaw(text); apply(pats);
        var pre = (data.domain && data.domain !== domain) ? MSG_MISMATCH.replace('@domain', data.domain) + ' ' : '';
        setStatus(pre + MSG_IMPORTED.replace('@n', pats.length));
      } catch (err) { setStatus(MSG_IMPORTFAIL.replace('@msg', err.message)); }
      e.target.value = ''; // allow re-importing the same file
    };
    reader.readAsText(file);
  });
  // Phase 2 (#209): download a copy of the findings scoped to the exclusion
  // list. Fetches the pre-built bugs.json on demand and filters it with the same
  // sample-based rule as the on-screen view — a finding is dropped when every
  // page we know about matches (for a >25-page finding that is the <=25 sample).
  // A finding with some non-matching pages is kept; its counts are recomputed
  // only when the sample is the complete list, otherwise the true counts stand.
  // Mirrors bugsCsvTable + csvField so the CSV matches the server export.
  function filterBugsData(reports, patterns) {
    var matchers = patterns.map(compile);
    var hit = function (u) { return matchers.some(function (m) { return m(u); }); };
    var out = [];
    reports.forEach(function (b) {
      var pages = b.affected_pages || [];
      var total = (b.frequency && b.frequency.pages_affected) || pages.length;
      var complete = pages.length > 0 && pages.length >= total;
      var remaining = pages.filter(function (u) { return !hit(u); });
      if (pages.length > 0 && remaining.length === 0) return;       // all known pages excluded → drop
      if (remaining.length === pages.length) { out.push(b); return; } // nothing excluded → keep as-is
      var nb = {}; for (var k in b) nb[k] = b[k];
      nb.affected_pages = remaining;
      if (complete && b.frequency) {                                // full list → recompute counts
        nb.frequency = {}; for (var fk in b.frequency) nb.frequency[fk] = b.frequency[fk];
        nb.frequency.pages_affected = remaining.length;
        if (b.frequency.instances) nb.frequency.instances = Math.round(b.frequency.instances * (remaining.length / pages.length));
      }
      out.push(nb);
    });
    return out;
  }
  function csvField(s) {
    var v = (s == null) ? '' : String(s);
    var safe = /^[=+\\-@]/.test(v) ? "'" + v : v;
    return /[",\\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
  }
  var CSV_HEADERS = ['bug_id','pattern_id','combined_id','engine','rule_id','rule_url','wcag_category','wcag_sc','wcag_name','wcag_level','wcag_version','severity','pages_affected','instances','total_pages_scanned','example_url','xpath','html_snippet','summary','description','steps_to_reproduce','suggested_fix','remediation_tip','testing_environment','impact_summary','impact_groups','first_seen','last_seen','weeks_seen','possible_duplicate_of','possible_duplicate_pattern','affected_pages_csv'];
  function bugsToCsv(reports) {
    var lines = [CSV_HEADERS.map(csvField).join(',')];
    reports.forEach(function (b) {
      var f = b.frequency || {};
      var groups = ((b.impact && b.impact.groups) || []).map(function (g) { return g.group + ' (' + g.percent + ')'; }).join('; ');
      var row = [b.instance_id, b.pattern_id, b.instance_id + ' (pattern ' + b.pattern_id + ')', b.engine_key, b.rule_id, b.rule_url || '', b.wcag_category || '', b.wcag_sc || '', b.wcag_name || '', b.wcag_level || '', b.wcag_version || '', b.severity, f.pages_affected, f.instances, f.total_pages_scanned, b.url || '', b.xpath || '', b.html_snippet || '', b.summary || '', b.description || '', (b.steps_to_reproduce || []).join(' | '), b.suggested_fix || '', b.remediation_tip || '', b.testing_environment || '', (b.impact && b.impact.summary) || '', groups, b.first_seen || '', b.last_seen || '', b.weeks_seen || '', b.possible_duplicate_of || '', b.possible_duplicate_pattern || '', b.affected_pages_csv || ''];
      lines.push(row.map(csvField).join(','));
    });
    return lines.join('\\n') + '\\n';
  }
  function downloadBlob(content, mime, fname) {
    var blob = new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a'); a.href = url; a.download = fname;
    document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
  }
  function withFiltered(cb) {
    var pats = currentPatterns();
    if (!pats.length || !bugsJsonHref) return;
    setStatus(MSG_PREPARING);
    fetch(bugsJsonHref).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (doc) {
        var reports = (doc && doc.reports) || [];
        cb(doc, filterBugsData(reports, pats), reports.length, pats);
      })
      .catch(function (err) { setStatus(MSG_DLFAIL.replace('@msg', err.message)); });
  }
  var stamp = function () { return new Date().toISOString().slice(0, 10); };
  var dlCsv = document.getElementById('exclude-dl-csv');
  if (dlCsv) dlCsv.addEventListener('click', function () {
    withFiltered(function (doc, filtered, total) {
      downloadBlob(bugsToCsv(filtered), 'text/csv', (domain || 'domain') + '_' + stamp() + '_bugs.filtered.csv');
      setStatus(MSG_DLDONE.replace('@n', filtered.length).replace('@total', total));
    });
  });
  var dlJson = document.getElementById('exclude-dl-json');
  if (dlJson) dlJson.addEventListener('click', function () {
    withFiltered(function (doc, filtered, total, pats) {
      var out = {}; for (var k in doc) out[k] = doc[k];
      out.reports = filtered; out.filtered_by = pats;
      downloadBlob(JSON.stringify(out, null, 1), 'application/json', (domain || 'domain') + '_' + stamp() + '_bugs.filtered.json');
      setStatus(MSG_DLDONE.replace('@n', filtered.length).replace('@total', total));
    });
  });
})();
<\/script>`;
}

// Progressive-enhancement filtering for the bug-report list. Reveals the
// filter form (hidden by default so no-JS users see every bug) and toggles
// each .bug <details> by its data-severity / data-category attributes.
const SCOPE_LIST_CAP = 40;

function scopeClassLabel(classification) {
  return {
    shared_component: t('Shared component'),
    mixed: t('Shared component and other elements'),
    candidate_shared_component: t('Possible shared component (unverified)'),
    not_attributed: t('Not attributed to a configured component'),
    undetermined: t('Undetermined (not enough evidence)'),
  }[classification] ?? t('Unclassified');
}

function scopeConfidenceLabel(confidence) {
  return { high: t('high confidence'), medium: t('medium confidence'), low: t('low confidence') }[confidence] ?? t('no confidence rating');
}

function scopeSignalLabel(signal) {
  return {
    class: t('element CSS class'),
    id: t('element id'),
    attribute: t('element attribute'),
    ancestry: t('ancestor in the selector'),
    dom_ancestry: t('element inside the component (DOM)'),
    script_origin: t('script origin observed'),
  }[signal] ?? signal;
}

/**
 * "Scope of analysis": answers how many URLs and implementations were seen and
 * which findings sit inside shared components, as plain HTML (no JavaScript).
 * Renders nothing unless the target configured component_signatures or
 * page_families, so fleets that do not opt in see no change.
 */
function scopeOfAnalysisBlock(summary, bugs) {
  const model = summary.sharedComponents ?? null;
  const families = summary.pageFamilies ?? null;
  const regions = summary.regions ?? null;
  if (!model && !families && !regions) return '';
  const link = (b) => `<a href="#${esc(b.instance_id)}">${esc(b.engine_key === 'axe-core' ? 'axe' : b.engine_key)}:${esc(b.rule_id)}</a>`;
  const list = (items) => items.length === 0
    ? `<p class="meta">${t('None.')}</p>`
    : `<ul class="scope-list">${items.slice(0, SCOPE_LIST_CAP).map((b) => `<li>${link(b)} <span class="bug-meta">${esc(t(b.severity))} · ${t('@pages pages', { '@pages': b.frequency.pages_affected })}</span></li>`).join('')}</ul>${items.length > SCOPE_LIST_CAP ? `<p class="meta">${t('@n more finding(s) are in the full list and downloads.', { '@n': items.length - SCOPE_LIST_CAP })}</p>` : ''}`;

  const classCounts = bugs.reduce((m, b) => {
    const key = b.component_scope?.classification ?? 'unclassified';
    m[key] = (m[key] ?? 0) + 1;
    return m;
  }, {});
  const pageSpecific = bugs.filter((b) => scopeViewsFor(b).pageSpecific);
  const shared = bugs.filter((b) => scopeViewsFor(b).sharedComponent);

  const urlLine = `<li>${t('@urls distinct URLs were scanned and @audited audited. Query variants count as separate URLs.', { '@urls': nf(summary.pagesScanned ?? 0), '@audited': nf(summary.pagesAudited ?? 0) })}</li>`;
  const familyLines = families
    ? families.families.map((f) => {
      const states = Object.entries(f.states ?? {}).map(([name, values]) => `${esc(name)}: ${Object.entries(values).map(([value, n]) => `${esc(value)} ${nf(n)}`).join(', ')}`).join('; ');
      const variants = Object.entries(f.variants ?? {}).map(([name, v]) => `${nf(v.distinct_values)} ${esc(name)}`).join(', ');
      return `<li>${t('@label: @urls URLs, @impl declared implementation(s).', { '@label': esc(f.label), '@urls': nf(f.url_count), '@impl': nf(f.implementation_count) })}${states ? ` ${t('States')} (${states}).` : ''}${variants ? ` ${t('Distinct values')}: ${variants}.` : ''}</li>`;
    }).join('')
    : '';
  const familySummary = families
    ? `<li>${t('@in URLs belong to @fam declared page familie(s); no implementation count is established for the other @out URLs. Nothing is sampled or merged.', { '@in': nf(families.urls_in_families), '@fam': nf(families.known_implementation_count), '@out': nf(families.urls_outside_families) })}</li>`
    : '';
  const observationLines = (model?.components ?? []).filter((c) => c.observation).map((c) => {
    const o = c.observation;
    const labels = o.button_labels.map((entry) => esc(entry.label)).join(', ');
    return `<li>${t('@label, as seen when pages were audited (best effort): present on @present of @observed pages, visible on @visible, shown as a dialog on @dialog.', { '@label': esc(c.label), '@present': nf(o.pages_present), '@observed': nf(o.pages_observed), '@visible': nf(o.pages_visible), '@dialog': nf(o.pages_with_dialog) })}${labels ? ` ${t('Button labels seen')}: ${labels}.` : ''} ${t('What such a component shows can vary by visitor, location and earlier choices, so these counts describe only what the scanner saw.')}</li>`;
  }).join('');
  const consentModel = model?.consent_handling ?? null;
  const consentLine = consentModel
    ? `<li>${t('Consent dialog handling (the scanner chose "@choice" once per run): audited with the dialog open on @open pages, after the dialog had been dismissed on @after pages, with no dialog seen on @none pages. Dialog findings are therefore recorded on the first page of each run, not on every page.', {
      '@choice': esc(consentModel.choice ?? ''),
      '@open': nf((consentModel.pages_by_state.dialog_open_then_clicked ?? 0) + (consentModel.pages_by_state.dialog_open ?? 0)),
      '@after': nf(consentModel.pages_by_state.after_decision ?? 0),
      '@none': nf(consentModel.pages_by_state.no_dialog ?? 0),
    })}</li>`
    : '';
  const classLine = model
    ? `<li>${t('@n engine finding(s): @shared in verified shared components, @mixed also with other elements, @cand possible shared component (unverified), @not not attributed, @und undetermined.', {
      '@n': bugs.length,
      '@shared': classCounts.shared_component ?? 0,
      '@mixed': classCounts.mixed ?? 0,
      '@cand': classCounts.candidate_shared_component ?? 0,
      '@not': classCounts.not_attributed ?? 0,
      '@und': (classCounts.undetermined ?? 0) + (classCounts.unclassified ?? 0),
    })}</li>`
    : '';

  const byComponent = new Map();
  for (const b of shared) {
    const id = b.component_scope.component_id;
    byComponent.set(id, [...(byComponent.get(id) ?? []), b]);
  }
  const componentBlocks = [...byComponent.entries()].map(([id, items]) => {
    const component = (model?.components ?? []).find((c) => c.id === id) ?? { label: id };
    const origins = (component.script_origins ?? []).filter((o) => o.observed).map((o) => `${esc(o.origin)} (${t('@n sampled pages', { '@n': nf(o.pages_observed) })})`).join(', ');
    const rows = items.map((b) => `<tr><th scope="row">${link(b)}</th><td>${esc(scopeClassLabel(b.component_scope.classification))}</td><td class="num">${nf(b.component_scope.pages_in_component)}</td><td class="num">${nf(b.frequency.pages_affected)}</td><td>${esc(t(b.severity))}</td></tr>`).join('');
    return `<section class="scope-component" aria-labelledby="scope-c-${esc(id)}">
<h5 id="scope-c-${esc(id)}">${esc(component.label)}</h5>
<p class="meta">${component.verified ? t('Verified') : t('Not verified')} (${esc(scopeConfidenceLabel(component.confidence))}). ${t('Signals observed')}: ${esc((component.signals_observed ?? []).map(scopeSignalLabel).join(', ') || t('none'))}.${origins ? ` ${t('Script origins')}: ${origins}.` : ''} ${t('@n distinct findings are listed separately; grouping never merges different rules.', { '@n': items.length })}</p>
<table><caption class="visually-hidden">${t('Findings attributed to @component', { '@component': esc(component.label) })}</caption>
<thead><tr><th scope="col">${t('Finding')}</th><th scope="col">${t('Attribution')}</th><th scope="col" class="num">${t('Pages in component')}</th><th scope="col" class="num">${t('Pages affected')}</th><th scope="col">${t('Severity')}</th></tr></thead>
<tbody>${rows}</tbody></table>
</section>`;
  }).join('');

  const regionRows = (regions?.regions ?? []).slice(0, SCOPE_LIST_CAP).map((region) => {
    const components = (region.components ?? []).map((component) => esc(component.id)).join(', ');
    return `<tr><th scope="row">${esc(region.label)}</th><td class="num">${nf(region.findings)}</td><td class="num">${nf(region.pages_affected_sum)}</td><td class="num">${nf(region.instances_total)}</td><td>${components || '—'}</td></tr>`;
  }).join('');
  const regionsBlock = regions && (regions.regions.length > 0 || regions.findings_without_evidence > 0)
    ? `<section id="scope-regions" aria-labelledby="h-scope-regions">
<h4 id="h-scope-regions">${t('Findings by page region')}</h4>
<p class="meta">${t('Each finding is placed by its first stored example, so these are sample-based counts. Pages and instances are summed across findings, not distinct counts.')}</p>
${regions.regions.length > 0 ? `<table><caption class="visually-hidden">${t('Findings grouped by the landmark region of their first stored example')}</caption>
<thead><tr><th scope="col">${t('Region')}</th><th scope="col" class="num">${t('Findings')}</th><th scope="col" class="num">${t('Pages (sum)')}</th><th scope="col" class="num">${t('Instances (sum)')}</th><th scope="col">${t('Component(s)')}</th></tr></thead>
<tbody>${regionRows}</tbody></table>` : ''}
<p class="meta">${t('@unclassified finding(s) had no landmark; @noevidence could not be located by the scanner.', { '@unclassified': nf(regions.findings_unclassified), '@noevidence': nf(regions.findings_without_evidence) })}${regions.csv ? ` <a href="${esc(regions.csv)}">${t('Download region CSV')}</a>.` : ''}</p>
</section>`
    : '';

  return `<section class="scope-of-analysis" aria-labelledby="h-scope">
<h3 id="h-scope">${t('Scope of analysis')}</h3>
<p class="note">${t('Every observed failure is counted. A failure is counted as an independent defect only when the evidence supports it. Attribution uses a sample of stored examples and does not change the score.')}</p>
<ul>${urlLine}${familySummary}${familyLines}${classLine}${observationLines}${consentLine}</ul>
${regionsBlock}
<nav aria-label="${esc(t('Scope views'))}"><ul class="scope-nav"><li><a href="#scope-full">${t('Full-page findings')}</a></li>${regionsBlock ? `<li><a href="#scope-regions">${t('Findings by page region')}</a></li>` : ''}${model ? `<li><a href="#scope-page">${t('Page-specific findings')}</a></li><li><a href="#scope-shared">${t('Shared-component findings')}</a></li>` : ''}</ul></nav>
<section id="scope-full" aria-labelledby="h-scope-full">
<h4 id="h-scope-full">${t('Full-page findings')}</h4>
<p class="meta">${t('All @n detected findings, including shared third-party components. This is the primary full-page evidence view and the one the score uses.', { '@n': bugs.length })}</p>
</section>${model ? `
<section id="scope-page" aria-labelledby="h-scope-page">
<h4 id="h-scope-page">${t('Page-specific findings (diagnostic view)')}</h4>
<p class="meta">${t('Leaves out only findings verified as belonging to a shared component: @shown of @n findings remain. This is not a complete WCAG assessment. Findings with some elements outside a component stay listed.', { '@shown': pageSpecific.length, '@n': bugs.length })}</p>
${list(pageSpecific)}
</section>
<section id="scope-shared" aria-labelledby="h-scope-shared">
<h4 id="h-scope-shared">${t('Shared-component findings')}</h4>
<p class="meta">${t('Grouped by probable implementation. Possible components rest on a single signal and are not verified. Fixing a component once can clear its findings on many URLs.')}</p>
${componentBlocks || `<p class="meta">${t('No findings were attributed to a configured shared component.')}</p>`}
</section>` : ''}
</section>`;
}

function bugFilterScript() {
  return `<script>
(function () {
  var form = document.querySelector('.bug-filter');
  if (!form) return;
  form.hidden = false;
  var showAll = document.getElementById('filter-all');
  var sev = document.getElementById('filter-sev');
  var cat = document.getElementById('filter-cat');
  var triage = document.getElementById('filter-triage');
  var dup = document.getElementById('filter-dup');
  var keyPage = document.getElementById('filter-key-page');
  var scope = document.getElementById('filter-scope');
  var count = document.getElementById('filter-count');
  var empty = document.querySelector('.bug-filter-empty');
  var bugs = Array.prototype.slice.call(document.querySelectorAll('.bug-list .bug'));
  function apply() {
    var s = sev.value, c = cat.value, t = triage ? triage.value : '', hideDup = dup.checked, keyPageOnly = keyPage ? keyPage.checked : false, showEverything = showAll.checked, sc = scope ? scope.value : '', shown = 0;
    // Triage and priority-URL filters implicitly expand to all priority tiers
    // so you can find triaged/key-page items that are normally hidden.
    var effectiveShowAll = showEverything || !!t || keyPageOnly;
    // Findings the viewer excluded (issue #209) are removed from view and from
    // the totals, so "showing N of M" reflects the viewer's chosen scope. With
    // no exclusions active these equal the full finding count / prioritized count.
    var effTotal = 0, effPrioritized = 0;
    bugs.forEach(function (b) {
      if (b.getAttribute('data-excluded') === '1') { b.hidden = true; return; }
      effTotal++;
      if (b.getAttribute('data-default-visible') === '1') effPrioritized++;
      var bugTriage = b.getAttribute('data-triage') || '';
      var triageOk = !t || (t === '__none__' ? !bugTriage : bugTriage === t);
      var scopeOk = !sc || (sc === 'page-specific' ? b.getAttribute('data-page-specific') !== '0' : b.getAttribute('data-shared-component') === '1');
      var ok = (effectiveShowAll || b.getAttribute('data-default-visible') === '1')
        && (!s || b.getAttribute('data-severity') === s)
        && (!c || b.getAttribute('data-category') === c)
        && (!hideDup || b.getAttribute('data-duplicate') !== '1')
        && (!keyPageOnly || b.getAttribute('data-key-page') === '1')
        && scopeOk
        && triageOk;
      b.hidden = !ok;
      if (ok) shown++;
    });
    var filtered = showEverything || s || c || t || hideDup || keyPageOnly || sc;
    count.textContent = filtered
      ? (showEverything && !t && !sc
          ? ${JSON.stringify(t('Showing all @count issue type(s).'))}.replace('@count', shown)
          : ${JSON.stringify(t('Showing @count of @total issue type(s).'))}.replace('@count', shown).replace('@total', effTotal))
      : ${JSON.stringify(t('Showing @count prioritized issue type(s) out of @total.'))}.replace('@count', effPrioritized).replace('@total', effTotal);
    if (sc === 'page-specific') count.textContent += ' ' + ${JSON.stringify(t('Page-specific view: a diagnostic filter, not a complete WCAG assessment.'))};
    if (sc === 'shared-component') count.textContent += ' ' + ${JSON.stringify(t('Shared-component view: findings with evidence of a shared component.'))};
    if (empty) empty.hidden = shown !== 0;
  }
  function reset() { showAll.checked = false; sev.value = ''; cat.value = ''; if (triage) triage.value = ''; dup.checked = false; if (keyPage) keyPage.checked = false; if (scope) scope.value = ''; apply(); }
  showAll.addEventListener('change', apply);
  sev.addEventListener('change', apply);
  cat.addEventListener('change', apply);
  if (triage) triage.addEventListener('change', apply);
  dup.addEventListener('change', apply);
  if (keyPage) keyPage.addEventListener('change', apply);
  if (scope) scope.addEventListener('change', apply);
  document.getElementById('filter-reset').addEventListener('click', reset);
  var r2 = document.getElementById('filter-reset-2');
  if (r2) r2.addEventListener('click', reset);
  // Expose apply() so the triage script can refresh the filter when triage state is restored or changed.
  window.__vitalApplyFilter = apply;
  apply();
})();
</script>`;
}

/**
 * Per-engine coverage: how many of the week's pages each engine ran on,
 * reflecting the configured weekly sampling rates.
 */
function coverageTable(summary) {
  const cov = summary.coverage;
  if (!cov || Object.keys(cov).length === 0) return '';
  const total = summary.pagesScanned || 1;
  const rows = Object.entries(cov)
    .sort((a, b) => b[1] - a[1])
    .map(([engine, n]) => `<tr><th scope="row">${esc(engine)}</th><td class="num">${n}</td><td class="num">${Math.round((100 * n) / total)}%</td></tr>`)
    .join('\n');
  const attemptLine = (summary.pagesAttempted != null)
    ? ` · ${t('@ok succeeded of @n attempted', { '@ok': summary.pagesSucceeded ?? '?', '@n': summary.pagesAttempted })}`
    : '';
  return `<details class="coverage">
<summary>${t('Scan coverage this week (@n pages@attempt)', { '@n': summary.pagesScanned, '@attempt': attemptLine })}</summary>
<table>
<caption>${t('Pages each engine ran on, per the configured weekly sampling rates.')}</caption>
<thead><tr><th scope="col">${t('Engine')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col" class="num">${t('Coverage')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</details>`;
}

/**
 * Embedded/linked non-HTML resources: PDFs, Office docs, iframes,
 * embedded media. Leads with what's NEW this week (the question a site
 * owner most wants answered), then the by-type inventory, with a CSV of
 * everything (incl. first-seen).
 */
const RESOURCE_LABELS = {
  pdf: 'PDF documents', document: 'Word/text documents', presentation: 'Presentations',
  spreadsheet: 'Spreadsheets', archive: 'Archives (zip, etc.)', video: 'Video files',
  audio: 'Audio files', image: 'Images', svg: 'SVG', iframe: 'Iframes',
  'embedded-media': 'Embedded media players', embed: 'Embeds / objects',
};
function resourcesSection(summary) {
  const r = summary.resources;
  if (!r) return '';
  const typeRows = Object.entries(r.byType)
    .sort((a, b) => b[1] - a[1])
    .map(([type, n]) => `<tr><th scope="row">${esc(t(RESOURCE_LABELS[type] ?? type))}</th><td class="num">${n}</td></tr>`)
    .join('\n');
  const newList = (r.newThisWeek ?? []);
  const newBlock = newList.length
    ? `<h3>${t('New this week (@n)', { '@n': newList.length })}</h3>
<ul>${newList.slice(0, 100).map((n) => `<li><span class="bug-meta">${esc(t(RESOURCE_LABELS[n.type] ?? n.type))}:</span> <a href="${esc(n.url)}">${esc(n.url)}</a></li>`).join('')}</ul>`
    : `<p>${t('No new resources first seen this week.')}</p>`;
  return `<section aria-labelledby="h-resources">
${heading('h-resources', t('Embedded & linked resources'))}
<p class="meta">${t('Non-HTML resources this site links to or embeds — PDFs, Office documents, iframes, and media. The site owner is responsible for their accessibility too.')} ${r.csv ? t('Full inventory with first-seen dates: <a href="@csv">CSV</a>.', { '@csv': esc(r.csv) }) : ''}</p>
${newBlock}
<table>
<caption>${t('@n distinct resources, by type.', { '@n': r.total })}</caption>
<thead><tr><th scope="col">${t('Type')}</th><th scope="col" class="num">${t('Count')}</th></tr></thead>
<tbody>${typeRows}</tbody>
</table>
</section>`;
}

/**
 * ACT-rule/page group counts are a compact view of mapping overlap. They do
 * not establish that two engines found the same element; finding details carry
 * the separate evidence-based correlation records for that conclusion.
 */
/**
 * What a finding is required to meet, from its conformance tier (see
 * applyFindingPolicy): a short badge and the WCAG criterion behind it.
 * Plain text, so the distinction never rests on color.
 */
function requirementLabel(b) {
  const sc = b.wcag_sc
    ? t('WCAG @sc (@version, Level @level)', { '@sc': esc(b.wcag_sc), '@version': esc(b.wcag_version ?? '2.x'), '@level': esc(b.wcag_level) })
    : '';
  const bestPractice = b.wcag_category === 'Best Practice';
  switch (tierOf(b)) {
    case 'legal': return { badge: t('Legally required'), detail: sc };
    case 'target': return { badge: t('Target'), detail: sc };
    case 'required': return { badge: t('Required'), detail: sc };
    case 'aspirational': return { badge: b.wcag_level === 'AAA' ? t('Aspirational (AAA)') : t('Aspirational'), detail: sc };
    case 'advisory': return bestPractice
      ? { badge: t('Best practice'), detail: t('not a WCAG requirement') }
      : { badge: t('Advisory'), detail: sc ? t('@sc, outside the conformance target', { '@sc': sc }) : '' };
    case 'not-applicable': return { badge: t('Not applicable'), detail: sc };
    default: return { badge: t('Needs review'), detail: t('no WCAG mapping') };
  }
}

function requirementCell(b) {
  const { badge, detail } = requirementLabel(b);
  return `<span class="sev-badge">${badge}</span>${detail ? ` <span class="bug-meta">${detail}</span>` : ''}`;
}

function conformanceText(conformance = {}) {
  const target = t('WCAG @version @level', { '@version': esc(conformance.version ?? '2.2'), '@level': esc(conformance.level ?? 'AA') });
  const base = conformance.legal_baseline;
  if (!base) return t('Required findings only, against the @target conformance target, ranked by pages affected × severity × people reached.', { '@target': target });
  const baseline = base.name
    ? t('@name: WCAG @version @level', { '@name': esc(base.name), '@version': esc(base.version), '@level': esc(base.level) })
    : t('WCAG @version @level', { '@version': esc(base.version), '@level': esc(base.level) });
  return t('Required findings only: legally required first (@baseline), then the rest of the @target target. Within each, ranked by pages affected × severity × people reached.', { '@baseline': baseline, '@target': target });
}

/**
 * "Fix these first" — the highest-leverage required findings for this
 * domain: legally required ones first, then the rest of the conformance
 * target, each ranked by pages affected × severity × people reached. AAA
 * (aspirational) and best-practice (advisory) findings are never mixed in;
 * they get their own, clearly labelled list below. Each row links its
 * remediation tip and the CSV of affected pages, so a team can act.
 */
function fixFirstSection(bugs, conformance) {
  if (bugs.length === 0) return '';
  const required = rankBugs(bugs.filter(isRequiredFinding), 8);
  const beyond = rankBugs(bugs.filter((b) => !isRequiredFinding(b) && tierOf(b) !== 'not-applicable'), 5);
  const howToFix = (b) => (b.remediation_tip ? esc(b.remediation_tip) : (b.suggested_fix ? esc(b.suggested_fix) : '—'));
  const issueCell = (b) => `<a href="${esc(pageHref('accessibility', b.instance_id))}">${esc(b.summary)}</a>${b.rule_url ? ` <a href="${esc(b.rule_url)}" class="bug-meta">${t('(rule↗)')}</a>` : ''}`;
  const evidence = (b) => (b.affected_pages_csv ? `<a href="${esc(b.affected_pages_csv)}">${t('pages (CSV)')}</a>` : '—');
  const requiredRows = required
    .map((b) => `<tr>
  <th scope="row">${issueCell(b)}</th>
  <td>${requirementCell(b)}</td>
  <td><span class="sev-badge">${esc(t(b.severity))}</span></td>
  <td class="num">${b.frequency.pages_affected}</td>
  <td>${b.impact?.groups?.length ? esc(b.impact.groups.map((g) => g.group).slice(0, 2).join(', ')) : '—'}</td>
  <td>${howToFix(b)}</td>
  <td>${evidence(b)}</td>
</tr>`)
    .join('\n');
  const beyondRows = beyond
    .map((b) => `<tr>
  <th scope="row">${issueCell(b)}</th>
  <td>${requirementCell(b)}</td>
  <td class="num">${b.frequency.pages_affected}</td>
  <td>${howToFix(b)}</td>
  <td>${evidence(b)}</td>
</tr>`)
    .join('\n');
  const requiredTable = required.length
    ? `<table>
<caption>${t('Top @n required issues to prioritize this week.', { '@n': required.length })}</caption>
<thead><tr><th scope="col">${t('Issue')}</th><th scope="col">${t('Requirement')}</th><th scope="col">${t('Severity')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col">${t('Who it affects')}</th><th scope="col">${t('How to fix')}</th><th scope="col">${t('Evidence')}</th></tr></thead>
<tbody>${requiredRows}</tbody>
</table>`
    : `<p class="note">${t('No findings against the required WCAG criteria this week. Automated testing finds only some barriers, so manual testing is still needed.')}</p>`;
  const beyondSection = beyond.length
    ? `<section aria-labelledby="h-beyond">
${heading('h-beyond', t('Beyond the requirements'), 3)}
<p class="meta">${t('Not required for conformance. AAA criteria are aspirational stretch goals and best practices are advisory: worth doing, after the required findings above.')}</p>
<table>
<caption>${t('Top @n aspirational, best-practice and unmapped issues.', { '@n': beyond.length })}</caption>
<thead><tr><th scope="col">${t('Issue')}</th><th scope="col">${t('Type')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col">${t('How to fix')}</th><th scope="col">${t('Evidence')}</th></tr></thead>
<tbody>${beyondRows}</tbody>
</table>
</section>`
    : '';
  return `<section aria-labelledby="h-fixfirst">
${heading('h-fixfirst', t('Fix these first'))}
<p class="meta">${conformanceText(conformance)} ${t('Fixing a shared component often clears many pages at once. Issue links go to the full bug detail on the <a href="accessible.html#h-bugs">Accessibility page</a>.')}</p>
${requiredTable}
${beyondSection}
</section>`;
}

/**
 * Security + web-standards checklists, ScanGov-style (per ScanGov's
 * Security/Botability/Usability topics), measured across our scan rather
 * than just the homepage. Pass/fail with a check icon; credits ScanGov.
 */
function checklist(items) {
  return `<ul class="checklist">${items
    .map((c) => `<li class="${c.pass ? 'pass' : 'fail'}"><span class="check" aria-hidden="true">${c.pass ? '✓' : '✗'}</span> ${esc(c.label)}${c.detail ? ` <span class="bug-meta">${esc(String(c.detail))}</span>` : ''}<span class="visually-hidden">: ${c.pass ? t('pass') : t('fail')}</span></li>`)
    .join('')}</ul>`;
}
// Shared intro credit for the ScanGov-style checks, reused on the Findable
// (standards) and Trustworthy (security) pages.
function scanGovMeta() {
  return `<p class="meta">${t('Web-standards, metadata, and security checks in the spirit of <a href="https://standards.scangov.org/">ScanGov</a> (methodology CC0), run across our scan rather than only the homepage.')}</p>`;
}

/**
 * The Progressive Web Resilience subsection of the "Findable?" page
 * (issue #145): manifest characteristics, service-worker state, and
 * installability (per-page, rolled up like `standards`), plus offline and
 * network resilience (per-origin, "latest wins" like security). Each row
 * is independent evidence — deliberately not another aggregate score.
 */
function resilienceSection(summary) {
  const res = summary.resilience;
  if (!res) return '';
  const badge = (status) => status === 'pass'
    ? `<span class="pwa-badge pwa-pass" aria-label="${esc(t('pass'))}">✓</span>`
    : status === 'fail'
      ? `<span class="pwa-badge pwa-fail" aria-label="${esc(t('fail'))}">✗</span>`
      : `<span class="pwa-badge pwa-partial" aria-label="${esc(t('not applicable'))}">~</span>`;
  const rows = res.checks.map((c) => `<tr>
<th scope="row">${esc(c.label)}</th>
<td>${badge(c.rate === 100 ? 'pass' : c.rate === 0 ? 'fail' : 'partial')} ${c.pass}/${c.total} ${t('pages')}</td>
<td class="bug-meta">${esc(c.why || '')}</td>
<td class="bug-meta">${c.evidenceExamples?.[0] ? `<a href="${esc(c.evidenceExamples[0].url)}">${esc(String(c.evidenceExamples[0].evidence)).slice(0, 80)}</a>` : '—'}</td>
</tr>`).join('');
  const offlineChecks = res.offline?.checks ?? [];
  const offlineBlock = offlineChecks.length ? `
<h4>${t('Offline & network resilience')}</h4>
${checklist(offlineChecks)}` : '';
  return `<h3>${t('Progressive Web Resilience')} <span class="bug-meta">${t('across @n page(s)', { '@n': res.pagesChecked })}</span></h3>
<p class="meta">${t('Capabilities that keep the site useful under real-world conditions — unreliable connectivity, interrupted sessions, mobile install. Not a compliance score: each row is independent evidence.')}</p>
<table>
<caption>${t('Progressive Web Resilience signals (lowest pass rate first).')}</caption>
<thead><tr><th scope="col">${t('Capability')}</th><th scope="col">${t('Result')}</th><th scope="col">${t('Why it matters')}</th><th scope="col">${t('Evidence')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>
${offlineBlock}`;
}

/**
 * "Findable?" — web standards & metadata: the ScanGov-style metadata checks,
 * open social presence, and Progressive Web Resilience. (Security and
 * public-interest live on the Trustworthy page, securitySection.)
 */
function standardsSection(summary) {
  const std = summary.standards;
  if (!std) return '';
  const checkRow = (c) => `<tr><th scope="row">${esc(c.label)}</th><td class="num">${c.rate}%</td><td class="num">${c.pass}/${c.total}</td></tr>`;
  return `<section aria-labelledby="h-standards">
${heading('h-standards', t('Web standards & metadata'))}
${scanGovMeta()}
<table>
<caption>${t('Share of checked pages passing each standard (lowest first).')}</caption>
<thead><tr><th scope="col">${t('Standard')}</th><th scope="col" class="num">${t('Pass rate')}</th><th scope="col" class="num">${t('Pages')}</th></tr></thead>
<tbody>${std.checks.map(checkRow).join('')}</tbody>
</table>
<p class="meta"><span class="bug-meta">${t('across @n page(s)', { '@n': std.pagesChecked })}</span></p>
${std.social?.length ? `<p class="meta">${t('Open social presence found:')} ${std.social.map((s) => `<a href="${esc(s.href)}">${esc(s.platform)}</a>`).join(', ')}.</p>` : `<p class="meta">${t('No Mastodon/Bluesky links detected on checked pages.')}</p>`}
${resilienceSection(summary)}
</section>`;
}

/**
 * "Trustworthy?" — security & domain hygiene plus the origin-level public-
 * interest signals (accessibility statement, carbon.txt, renewable hosting,
 * sitemaps).
 */
function securitySection(summary) {
  const sec = summary.security;
  const pi = summary.publicInterest ?? null;
  if (!sec && !pi) return '';
  const secBlock = sec ? `
<h3>${t('Security & domain hygiene')} <span class="bug-meta">${t('@passed/@total on the origin', { '@passed': sec.passed, '@total': sec.total })}</span></h3>
${checklist(sec.checks)}` : '';
  return `<section aria-labelledby="h-security">
${heading('h-security', t('Security & public interest'))}
${scanGovMeta()}
${secBlock}
${publicInterestSection(pi)}
</section>`;
}

function publicInterestSection(pi) {
  if (!pi) return '';

  const badge = (result) => {
    if (result === 'pass') return `<span class="pwa-badge pwa-pass" aria-label="${esc(t('pass'))}">✓</span>`;
    if (result === 'fail') return `<span class="pwa-badge pwa-fail" aria-label="${esc(t('not found'))}">✗</span>`;
    return `<span class="pwa-badge pwa-partial" aria-label="${esc(t('unknown'))}">~</span>`;
  };

  const urlCell = (url) => url ? `<a href="${esc(url)}">${esc(url.replace(/^https?:\/\//, ''))}</a>` : '—';

  // Accessibility statement row.
  const a = pi.a11yStatement ?? {};
  const a11yConf = a.confidence ? ` <span class="bug-meta">(${esc(a.confidence)} confidence)</span>` : '';
  const found3 = (r) => r === 'pass' ? t('Found') : r === 'fail' ? t('Not found') : t('Unknown');
  const a11yRow = `<tr>
  <th scope="row">${t('Accessibility statement')}</th>
  <td>${badge(a.result ?? 'unknown')} ${found3(a.result)}${a11yConf}</td>
  <td>${urlCell(a.url)}</td>
  <td class="bug-meta">${a.checkedAt ? esc(a.checkedAt.slice(0, 10)) : '—'}</td>
</tr>`;

  // carbon.txt row.
  const c = pi.carbonTxt ?? {};
  const carbonValidity = c.result === 'pass' ? (c.valid ? ' · file appears valid' : ' · file may be malformed') : '';
  const carbonFields = c.fields && Object.keys(c.fields).length
    ? ` · fields: ${esc(Object.keys(c.fields).slice(0, 4).join(', '))}` : '';
  const carbonRow = `<tr>
  <th scope="row">carbon.txt</th>
  <td>${badge(c.result ?? 'unknown')} ${found3(c.result)}${esc(carbonValidity + carbonFields)}</td>
  <td>${urlCell(c.url)}</td>
  <td class="bug-meta">${c.checkedAt ? esc(c.checkedAt.slice(0, 10)) : '—'}</td>
</tr>`;

  // Green Web Foundation row.
  const g = pi.greenWebFoundation ?? {};
  const gwfDetail = g.hostedBy ? ` · hosted by ${esc(g.hostedBy)}` : '';
  const gwfRow = `<tr>
  <th scope="row">${t('Renewable hosting')} <span class="bug-meta">(Green Web Foundation)</span></th>
  <td>${badge(g.result ?? 'unknown')} ${g.result === 'pass' ? t('Green') : g.result === 'fail' ? t('Not green') : t('Unknown')}${esc(gwfDetail)}</td>
  <td>${g.url ? `<a href="${esc(g.url)}">${t('API response')}</a>` : '—'}</td>
  <td class="bug-meta">${g.checkedAt ? esc(g.checkedAt.slice(0, 10)) : '—'}</td>
</tr>`;

  // Sitemap rows.
  const s = pi.sitemaps ?? {};
  const xmlRow = `<tr>
  <th scope="row">${t('XML sitemap')}</th>
  <td>${badge(s.xml?.found ? 'pass' : 'fail')} ${s.xml?.found ? t('Found') : t('Not found')}</td>
  <td>${urlCell(s.xml?.url)}</td>
  <td class="bug-meta">${s.checkedAt ? esc(s.checkedAt.slice(0, 10)) : '—'}</td>
</tr>`;
  const humanRow = `<tr>
  <th scope="row">${t('Human-readable sitemap')}</th>
  <td>${badge(s.human?.found ? 'pass' : 'fail')} ${s.human?.found ? t('Found') : t('Not found')}</td>
  <td>${urlCell(s.human?.url)}</td>
  <td class="bug-meta">${s.checkedAt ? esc(s.checkedAt.slice(0, 10)) : '—'}</td>
</tr>`;

  return `<h3>${t('Public interest & sustainability signals')} <span class="bug-meta">${t('origin-level checks')}</span></h3>
<table>
<caption>${t('Checks run once per week against the domain origin. ✓ = found/green · ✗ = not found · ~ = uncertain.')}</caption>
<thead><tr><th scope="col">${t('Check')}</th><th scope="col">${t('Result')}</th><th scope="col">${t('URL')}</th><th scope="col">${t('Checked')}</th></tr></thead>
<tbody>
${a11yRow}
${carbonRow}
${gwfRow}
${xmlRow}
${humanRow}
</tbody>
</table>`;
}

function consensusSection(summary, bugs = []) {
  const c = summary.consensus;
  if (!c || c.uniqueIssues === 0) return '';
  const naive = c.rawAxe + c.rawAlfa;
  const saved = naive - c.uniqueIssues;

  // Build a lookup from axe rule_id → bug instance_id so we can link to
  // the full bug detail on the accessibility page.
  const bugByAxeRule = new Map();
  for (const b of bugs) {
    if (b.engine_key === 'axe-core' && b.rule_id && b.instance_id) {
      bugByAxeRule.set(b.rule_id, b.instance_id);
    }
  }

  // ACT-rule/page keys represented by both engines. This is mapping overlap,
  // not a same-element conclusion; that evidence lives on each finding.
  const axeRules = summary.axe?.rules ?? {};
  const alfaRules = summary.alfa?.rules ?? {};
  const both = Object.values(c.byKey ?? {})
    .filter((g) => g.engines === 'both')
    .sort((a, b) => b.pages - a.pages);
  const bothRows = both
    .map((g) => {
      const axeId = g.axeRules[0];
      const alfaId = g.alfaRules[0];
      const help = axeId
        ? (rulePlainLabel('axe-core', axeId, { help: axeRules[axeId]?.help }) ?? axeId)
        : (alfaId ? (rulePlainLabel('alfa', alfaId) ?? alfaId) : '');
      const axeUrl = axeId ? axeRules[axeId]?.helpUrl : null;
      const alfaUrl = alfaId ? alfaRules[alfaId]?.ruleUrl : null;
      const actUrl = g.actRuleId ? `https://act-rules.github.io/rules/${esc(g.actRuleId)}` : null;
      const links = [
        axeUrl ? `<a href="${esc(axeUrl)}">axe ${esc(axeId)}</a>` : (axeId ? `axe ${esc(axeId)}` : ''),
        alfaUrl ? `<a href="${esc(alfaUrl)}">Alfa ${esc(alfaId)}</a>` : (alfaId ? `Alfa ${esc(alfaId)}` : ''),
        actUrl ? `<a href="${esc(actUrl)}">ACT ${esc(g.actRuleId)}</a>` : '',
      ].filter(Boolean).join(' · ');
      // Link to the axe bug detail on the accessibility page if available.
      const bugAnchor = axeId ? bugByAxeRule.get(axeId) : null;
      const issueCell = bugAnchor
        ? `<a href="${esc(pageHref('accessibility', bugAnchor))}">${esc(help)}</a>`
        : esc(help);
      return `<tr><th scope="row">${issueCell}</th><td class="num">${g.pages}</td><td class="bug-meta">${links}</td></tr>`;
    })
    .join('\n');
  const bothTable = both.length
    ? `<details class="engine-findings" open>
<summary>${t('@n ACT rule/page group(s) overlap between engines', { '@n': both.length })}</summary>
<p class="meta">${t('A matching ACT rule and page shows rule/page overlap only. It does not confirm the same element or barrier; review the correlation evidence in each finding.')}</p>
<table>
<caption>${t('ACT rule/page groups mapped by both axe-core and Alfa in @week, by pages affected.', { '@week': esc(summary.week) })}</caption>
<thead><tr><th scope="col">${t('Rule label')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col">${t('Rule references')}</th></tr></thead>
<tbody>${bothRows}</tbody>
</table>
</details>`
    : `<p class="meta">${t('No ACT rule/page groups were mapped by both engines this week.')}</p>`;

  return `<section aria-labelledby="h-consensus">
${heading('h-consensus', t('Cross-engine ACT evidence'))}
<p class="meta">${t('These counts group engine rules by their canonical ACT rule and affected page. A shared key is not proof that both engines tested the same element.')}${saved > 0 ? ` ${t('(@records engine rule/page records → @groups grouped keys)', { '@records': naive, '@groups': c.uniqueIssues })}` : ''}</p>
<dl class="ledger">
  <div><dt>${t('ACT rule/page groups')}</dt><dd>${c.uniqueIssues}</dd></div>
  <div><dt>${t('Groups with both engines')}</dt><dd>${c.consensus}</dd></div>
  <div><dt>${t('Groups with axe only')}</dt><dd>${c.axeOnly}</dd></div>
  <div><dt>${t('Groups with Alfa only')}</dt><dd>${c.alfaOnly}</dd></div>
</dl>
${bothTable}
</section>`;
}

/**
 * Standalone Lighthouse page for a domain/week: every sampled URL with
 * its category scores (performance, accessibility, best-practices, SEO,
 * and the experimental agentic-browsing score) plus Core Web Vitals
 * metrics. Linked from the domain report. Returns null if no LH data.
 */
// Human labels for the recommendation categories (engine uses LH category ids).
// Lighthouse titles mark code with Markdown backticks ("the `Issues` panel").
const lhTitle = (title) => esc(title).replace(/`([^`]+)`/g, '<code>$1</code>');

const LH_CATEGORY_LABELS = {
  performance: 'Performance',
  seo: 'SEO',
  'best-practices': 'Best Practices',
  'agentic-browsing': 'Agentic (AI-readiness)',
};
const LH_CATEGORY_ORDER = ['performance', 'best-practices', 'seo', 'agentic-browsing'];

/** "340 KB", "1.2 MB", or '' for zero. */
function fmtSavingsBytes(b) {
  if (!b) return '';
  return b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`;
}

/**
 * Recommendations rolled up from Lighthouse's non-accessibility audits,
 * grouped by category and ranked by pages affected then estimated impact.
 * Mirrors the axe rule table: each row is an issue with how many sampled
 * pages it hit and an estimated saving where Lighthouse provides one.
 */
function lighthouseRecommendations(recommendations, pagesSampled) {
  if (!recommendations?.length) return '';
  const byCat = {};
  for (const r of recommendations) (byCat[r.category] ??= []).push(r);
  const sections = LH_CATEGORY_ORDER
    .filter((cat) => byCat[cat]?.length)
    .map((cat) => {
      const savings = (bytes, ms) => [bytes ? fmtSavingsBytes(bytes) : '', ms ? `${(ms / 1000).toFixed(1)}s` : '']
        .filter(Boolean).join(' · ') || '—';
      const rows = byCat[cat]
        .map((r) => `<tr>
  <th scope="row">${lhTitle(r.title)}</th>
  <td class="num">${r.pages}/${pagesSampled}</td>
  <td class="num">${savings(r.savingsBytesMedian, r.savingsMsMedian)}</td>
  <td class="num">${savings(r.savingsBytesP75, r.savingsMsP75)}</td>
  <td class="num">${r.savingsBytes ? fmtSavingsBytes(r.savingsBytes) : '—'}</td>
</tr>`)
        .join('\n');
      return `<h3>${esc(t(LH_CATEGORY_LABELS[cat] ?? cat))}</h3>
<table>
<caption>${t('@cat recommendations from Lighthouse, by sampled pages affected.', { '@cat': esc(t(LH_CATEGORY_LABELS[cat] ?? cat)) })}</caption>
<thead><tr><th scope="col">${t('Recommendation')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col" class="num">${t('Median per page')}</th><th scope="col" class="num">${t('75th percentile')}</th><th scope="col" class="num">${t('Total transfer (sampled pages)')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>`;
    })
    .join('\n');
  return `<section aria-labelledby="h-lh-reco">
${heading('h-lh-reco', t('Recommendations'))}
<p class="meta">${t('Issues Lighthouse flagged across the @n sampled page(s), beyond the headline scores — grouped by category and ranked by how many pages they affect. Savings are Lighthouse\'s own estimates. Median and 75th percentile are per affected page; total transfer is summed across sampled pages and is not one visitor\'s saving. Time savings are per page and are never summed into a single user-experience claim. Accessibility audits are intentionally omitted; they overlap with the axe-core findings on the <a href="accessible.html">Accessibility page</a>.', { '@n': pagesSampled })}</p>
${sections}
</section>`;
}

/**
 * Plain-language explainer for the Agentic (AI-readiness) score, which is new
 * in Lighthouse 13.4+ and unfamiliar to most readers.
 */
function agenticExplainer(lh) {
  if (lh.medianAgentic == null) return '';
  const agenticRecos = (lh.recommendations ?? []).filter((r) => r.category === 'agentic-browsing');
  const gaps = agenticRecos.length
    ? `<p class="meta">${t('Gaps found on the sampled pages:')} ${agenticRecos.map((r) => `${lhTitle(r.title)} (${r.pages})`).join(', ')}.</p>`
    : '';
  return `<section aria-labelledby="h-lh-agentic">
${heading('h-lh-agentic', t('What the Agentic score means'))}
<p>${t('The <strong>Agentic (AI-readiness)</strong> score is new in Google Lighthouse (13.4+). It measures how well a page works for <strong>AI agents and assistants</strong> — the tools that increasingly mediate how people find and use government services. It checks for things like an <code>llms.txt</code> file (a machine-readable guide for language models), valid <a href="https://schema.org/">structured data</a>, a well-formed accessibility tree that agents can parse, and <a href="https://github.com/webmachinelearning/webmcp">WebMCP</a> tool/form descriptions. A higher score means an AI assistant is more likely to understand the page and complete tasks on a citizen\'s behalf correctly.')}</p>
<p class="meta">${t('It is experimental and evolving; treat it as a forward-looking signal, not a compliance requirement.')} ${t('Median across sampled pages:')} <strong>${fmtScore(lh.medianAgentic)}</strong>.</p>
${gaps}
</section>`;
}

export function renderLighthousePage(target, summary, csvHref, jsonHref, series = []) {
  const lh = summary.lighthouse;
  if (!lh || !lh.pageDetail?.length) {
    return emptyCriterionPage(target, summary, { active: 'lighthouse', label: 'Lighthouse', message: 'No Lighthouse audits ran on this week\'s sampled pages (Lighthouse is sampled at a low rate; some weeks have none).' });
  }
  const ms = (v) => (v == null ? 'n/a' : `${(v / 1000).toFixed(1)}s`);
  const sc = (v) => (v == null ? 'n/a' : `${v}`);
  const cell = (html, sort) => ({ html, sort: sort == null ? -1 : sort });
  // Sortable per-page table: page name sorts alphabetically, metrics numerically.
  const cols = [
    { label: 'Page' }, { label: 'Perf', num: 1 }, { label: 'A11y', num: 1 },
    { label: 'Best practices', num: 1 }, { label: 'SEO', num: 1 },
    { label: 'Agentic', num: 1 },
    { label: 'FCP', num: 1 }, { label: 'LCP', num: 1 }, { label: 'Speed Index', num: 1 },
    { label: 'TBT', num: 1 }, { label: 'CLS', num: 1 },
  ];
  const rows = lh.pageDetail.map((p) => {
    const path = (() => { try { return new URL(p.url).pathname || '/'; } catch { return p.url; } })();
    const m = p.metrics || {};
    return [
      cell(`<a class="url" href="${esc(p.url)}" title="${esc(p.url)}">${esc(path)}</a>`, path),
      cell(sc(p.scores.performance), p.scores.performance), cell(sc(p.scores.accessibility), p.scores.accessibility),
      cell(sc(p.scores.bestPractices), p.scores.bestPractices), cell(sc(p.scores.seo), p.scores.seo),
      cell(sc(p.scores.agentic), p.scores.agentic),
      cell(ms(m.firstContentfulPaintMs), m.firstContentfulPaintMs), cell(ms(m.largestContentfulPaintMs), m.largestContentfulPaintMs),
      cell(ms(m.speedIndexMs), m.speedIndexMs), cell(ms(m.totalBlockingTimeMs), m.totalBlockingTimeMs),
      cell(p.metrics.cumulativeLayoutShift ?? 'n/a', p.metrics.cumulativeLayoutShift),
    ];
  });
  const m = lh.metrics ?? {};
  const weights = summary.sustainability?.bytesList ?? [];
  const impact = performanceImpact(lh.pageDetail, weights, target.page_loads_per_week ?? null);

  const dlLinks = [
    csvHref ? `<a href="${esc(csvHref)}">${t('CSV (per-page scores)')}</a>` : '',
    jsonHref ? `<a href="${esc(jsonHref)}">${t('JSON (AI-ready, includes recommendations)')}</a>` : '',
    summary.priorityPagesCsv ? `<a href="${esc(summary.priorityPagesCsv)}">${t('Priority pages CSV')}</a>` : '',
    summary.priorityPagesJson ? `<a href="${esc(summary.priorityPagesJson)}">${t('Priority pages JSON')}</a>` : '',
  ].filter(Boolean);

  const body = `
<h1>${esc(target.domain)}: ${t("Lighthouse")} — ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav('lighthouse')}
<p class="meta">${t('@n pages sampled by Google Lighthouse (its own headless Chrome). Scores are 0–100 (higher is better); metrics are Core Web Vitals.', { '@n': lh.pageDetail.length })}${dlLinks.length ? ` ${t('Download:')} ${dlLinks.join(' · ')}.` : ''}</p>
${series.length > 1 ? `<section aria-labelledby="h-lh-trend">
${heading('h-lh-trend', t('Trend'))}
${lighthouseCategoryTrendChart(series)}
<p class="meta see-history"><a href="${esc(pageHref('history'))}"><strong>${esc(t('History & Trends'))} →</strong></a> ${t('Severity, Lighthouse and other measures across @n weeks.', { '@n': nf(series.length) })}</p>
</section>` : ''}
${impact ? perfImpactSection(impact) : ''}
<section aria-labelledby="h-lh-medians">
${heading('h-lh-medians', t('Medians across sampled pages'))}
<dl class="ledger">
  <div><dt>${t('Performance')}</dt><dd>${fmtScore(lh.medianPerformance)}</dd></div>
  <div><dt>${t('Accessibility')}</dt><dd>${fmtScore(lh.medianAccessibility)}</dd></div>
  <div><dt>${t('Best practices')}</dt><dd>${fmtScore(lh.medianBestPractices)}</dd></div>
  <div><dt>${t('SEO')}</dt><dd>${fmtScore(lh.medianSeo)}</dd></div>
  ${lh.medianAgentic != null ? `<div><dt>${t('Agentic browsing')}</dt><dd>${fmtScore(lh.medianAgentic)}</dd></div>` : ''}
  <div><dt>${t('Largest Contentful Paint')}</dt><dd>${ms(m.largestContentfulPaintMs)}</dd></div>
  <div><dt>${t('First Contentful Paint')}</dt><dd>${ms(m.firstContentfulPaintMs)}</dd></div>
  <div><dt>${t('Speed Index')}</dt><dd>${ms(m.speedIndexMs)}</dd></div>
  <div><dt>${t('Total Blocking Time')}</dt><dd>${ms(m.totalBlockingTimeMs)}</dd></div>
  <div><dt>${t('Cumulative Layout Shift')}</dt><dd>${m.cumulativeLayoutShift ?? t('n/a')}</dd></div>
</dl>
</section>
${lighthouseRecommendations(lh.recommendations, lh.pageDetail.length)}
${agenticExplainer(lh)}
<section aria-labelledby="h-lh-pages">
${heading('h-lh-pages', t('Per-page results'))}
${sortableTable(t('Lighthouse scores and Core Web Vitals per sampled page (@week). Agentic = experimental agentic-browsing score. PWA / offline readiness is tracked in the Standards tab (Lighthouse 12+ removed the PWA category).', { '@week': summary.week }), cols, rows)}
</section>`;
  return layout({
    title: `${target.domain} Lighthouse ${summary.week} | vital-scans`,
    page: "lighthouse",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t("Lighthouse")}</li>`,
    body,
    depth: 3,
    extraScript: SORT_SCRIPT,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * Performance-impact section: extra wait time and data vs Google's
 * benchmarks (LCP 2.5s, page weight 1.6 MB). Per-page averages always;
 * site-wide totals + Wikipedia-copies when traffic is configured.
 */
function perfImpactSection(impact) {
  const secs = (ms) => (ms == null ? 'n/a' : `${(ms / 1000).toFixed(1)}s`);
  const mb = (b) => (b == null ? 'n/a' : `${(b / 1e6).toFixed(2)} MB`);
  const totals = impact.totals;
  return `<section aria-labelledby="h-lh-impact">
${heading('h-lh-impact', t('Performance impact'))}
<p class="meta">How far pages fall short of Google's "good" benchmarks: Largest Contentful Paint ≤ 2.5s and page weight ≤ 1.6 MB. Lower is better.</p>
<dl class="ledger">
  <div><dt>Avg extra LCP over 2.5s</dt><dd>${secs(impact.avgExtraLcpMs)}<span class="bug-meta"> ${impact.pagesOverLcp}/${impact.lcpPages} pages over</span></dd></div>
  <div><dt>Avg extra weight over 1.6 MB</dt><dd>${mb(impact.avgExtraWeightBytes)}<span class="bug-meta"> ${impact.pagesOverWeight}/${impact.weightPages} pages over</span></dd></div>
</dl>
${totals ? `<p>With an estimated <strong>${totals.pageLoadsPerWeek.toLocaleString()}</strong> page loads/week, that is roughly <strong>${esc(totals.extraSecondsHuman)}</strong> of extra waiting and <strong>${esc(totals.extraBytesHuman)}</strong> of extra data transferred per week${totals.wikipediaCopies > 0 ? ` (~${totals.wikipediaCopies.toLocaleString()} copies of Wikipedia)` : ''}. Rough estimate, traffic spread evenly across sampled pages.</p>`
    : `<p class="meta">Set <code>page_loads_per_week</code> for this target to also estimate total wasted time and data (the way <a href="https://github.com/mgifford/daily-dap">daily-dap</a> uses traffic counts).</p>`}
</section>`;
}

// Label for the readability "Scored" column. A page can be left unscored
// for two different reasons; showing "too little prose" for a 300k-word
// tabular page (see issue #201) reads as a contradiction. Prefer the
// engine's recorded reason; for rows from older scans (no reason stored)
// infer it from word count so historical reports read correctly too.
function scoredLabel(r) {
  if (r.scored) return t('yes');
  const reason = r.scoreSkipReason || (r.wordCount >= 100 ? 'non-prose' : 'too-little-text');
  return reason === 'non-prose' ? t('not prose (tables/data)') : t('too little text');
}

function spellingLocaleLabel(locale) {
  switch (locale) {
    case 'en-GB': return t('British English');
    case 'en-CA': return t('Canadian English');
    case 'en-AU': return t('Australian English');
    default: return t('US English');
  }
}

/**
 * Standalone readability page: a sortable table of every prose page with
 * its word count, Flesch Reading Ease and Flesch-Kincaid grade, plus
 * documentation of what the metrics mean. Returns null if no data.
 */
export function renderReadabilityPage(target, summary, csvHref) {
  const pl = summary.plainLanguage;
  if (!pl || !pl.pageRows?.length) {
    return emptyCriterionPage(target, summary, { active: 'readability', label: 'Readability', message: 'No readable prose pages were sampled this week, so there are no readability metrics to report.' });
  }
  const cell = (html, sort) => ({ html, sort: sort === '' || sort == null ? -1 : sort });
  const cols = [
    { label: 'Page' }, { label: 'Words', num: 1 }, { label: 'Reading ease', num: 1 },
    { label: 'Grade level', num: 1 }, { label: 'Scored', num: 0 },
  ];
  const rows = pl.pageRows.map((r) => {
    const path = (() => { try { return new URL(r.url).pathname || '/'; } catch { return r.url; } })();
    return [
      cell(`<a class="url" href="${esc(r.url)}" title="${esc(r.url)}">${esc(path)}</a>`, path),
      cell(String(r.wordCount), r.wordCount),
      cell(r.fleschReadingEase === '' ? t('n/a') : String(r.fleschReadingEase), r.fleschReadingEase),
      cell(r.fleschKincaidGrade === '' ? t('n/a') : String(r.fleschKincaidGrade), r.fleschKincaidGrade),
      cell(scoredLabel(r), r.scored ? 1 : 0),
    ];
  });
  const acronyms = summary.plainLanguage?.topUnexplainedAcronyms ?? [];
  const misspellings = summary.plainLanguage?.topMisspellings ?? [];
  const spellingLocales = summary.plainLanguage?.spellingLocales?.length ? summary.plainLanguage.spellingLocales : ['en-US'];
  const dictionaryNote = spellingLocales.length === 1
    ? t('Checked against the @dictionary dictionary.', { '@dictionary': spellingLocaleLabel(spellingLocales[0]) })
    : t('Checked against the @dictionary dictionaries.', { '@dictionary': spellingLocales.map(spellingLocaleLabel).join(', ') });
  const body = `
<h1>${esc(target.domain)}: ${t("Readability")} — ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav('readability')}
<p class="meta">${t('Plain-language metrics for the main content of each scanned page (navigation, header, and footer excluded).')} ${csvHref ? `<a href="${esc(csvHref)}">${t('Download CSV')}</a>.` : ''}</p>
<section aria-labelledby="h-read-about">
${heading('h-read-about', t('What these mean'))}
<dl class="ledger">
  <div><dt>${t('Words per page')}</dt><dd>${t('Main-content word count.')}<span class="bug-meta"> ${t('Median @n', { '@n': pl.medianWordsPerPage ?? t('n/a') })}</span></dd></div>
  <div><dt>${t('Reading ease (Flesch)')}</dt><dd>${t('0–100; higher is easier. ~60+ is plain language; below ~30 is very hard.')}<span class="bug-meta"> ${t('Median @n', { '@n': pl.medianReadingEase ?? t('n/a') })}</span></dd></div>
  <div><dt>${t('Grade level (Flesch-Kincaid)')}</dt><dd>${t('US school grade needed to read it; aim for ~8 or lower for the public.')}<span class="bug-meta"> ${t('Median @n', { '@n': pl.medianGrade ?? t('n/a') })}</span></dd></div>
  <div><dt>${t('Scored')}</dt><dd>${t('A reading grade is only meaningful on running prose, so we score a page only when it has enough of it. Pages that are mostly links or cards (too little text) or mostly tables and data (not prose) are left unscored — a grade there would be misleading, no matter how many words they contain.')}<span class="bug-meta"> ${t('@scored of @checked scored', { '@scored': pl.pagesScored, '@checked': pl.pagesChecked })}</span></dd></div>
</dl>
<p class="meta">${t('Heuristics for triage and trends, not authoritative linguistics. They flag pages worth a human plain-language review.')}</p>
</section>
<section aria-labelledby="h-read-pages">
${heading('h-read-pages', t('Per-page readability'))}
${sortableTable(t('Readability per scanned page (@week).', { '@week': summary.week }), cols, rows)}
</section>
${acronyms.length ? `<section aria-labelledby="h-acronyms">
${heading('h-acronyms', t('Unexplained acronyms'))}
<p class="meta">${t('Acronyms used without an on-page expansion (e.g. "Centers for Medicare &amp; Medicaid Services (CMS)"), by pages affected.')}${downloadLinks(summary.plainLanguage?.acronymsCsv, summary.plainLanguage?.acronymsJson)}</p>
<ul>${acronyms.map((a) => `<li><code>${esc(a.acronym)}</code> — ${t('@n page(s)', { '@n': a.pages })}</li>`).join('')}</ul>
</section>` : ''}
${misspellings.length ? `<section aria-labelledby="h-spelling">
${heading('h-spelling', t('Possible misspellings'))}
<p class="meta">${t('Main-content words not found in the dictionary or the project allowlist, by pages affected. Government and medical jargon may be false positives — add real terms to <code>config/spelling-allowlist.txt</code>.')} ${dictionaryNote}${downloadLinks(summary.plainLanguage?.spellingCsv, summary.plainLanguage?.spellingJson)}</p>
<ul>${misspellings.map((m) => `<li><code>${esc(m.word)}</code> — ${t('@n page(s)', { '@n': m.pages })}</li>`).join('')}</ul>
</section>` : ''}`;
  return layout({
    title: `${target.domain} Readability ${summary.week} | vital-scans`,
    page: "readability",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t("Readability")}</li>`,
    body,
    depth: 3,
    extraScript: SORT_SCRIPT,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * Standalone tech-detection page for a domain/week. Lists all technologies
 * identified across the sampled pages, grouped by category (CMS, framework,
 * analytics, CDN, etc.), with confidence level and the evidence signals that
 * triggered each detection. Linked from the domain's subnav when data exists.
 */
export function renderTechPage(target, summary, csvHref) {
  if (!summary.tech?.length) {
    return emptyCriterionPage(target, summary, { active: 'tech', label: 'Technology stack', message: 'No technology was detected in this week\'s sampled pages.' });
  }
  // Denominator for coverage is the number of pages the tech engine actually
  // ran on (its sample), not every page scanned — so "59% (63 of 106)" reads
  // as "found on 63 of the 106 pages we checked for technology".
  const techRan = summary.coverage?.tech ?? null;
  const coverage = (d) => {
    if (!techRan) return `${d.pagesConfirmed}`;
    return `${Math.round((100 * d.pagesConfirmed) / techRan)}% <span class="bug-meta">(${d.pagesConfirmed} of ${techRan})</span>`;
  };
  const byCategory = {};
  for (const d of summary.tech) {
    (byCategory[d.category] ??= []).push(d);
  }
  const confColor = (c) => c === 100 ? 'var(--better)' : c >= 75 ? 'var(--accent)' : 'var(--muted)';
  const sections = Object.entries(byCategory)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cat, items]) => {
      const rows = items
        .map((d) => {
          const nameCell = d.website
            ? `<a href="${esc(d.website)}">${esc(d.name)}</a>`
            : esc(d.name);
          const examples = (d.examplePages ?? []).length
            ? `<details><summary class="bug-meta">${t('@n example page(s)', { '@n': d.examplePages.length })}</summary><ul>${d.examplePages.map((u) => `<li>${urlCell(u)}</li>`).join('')}</ul></details>`
            : '';
          return `<tr>
  <th scope="row">${nameCell}${d.version ? ` <span class="bug-meta">v${esc(d.version)}</span>` : ''}${examples}</th>
  <td class="num" style="color:${confColor(d.confidence)}">${d.confidence}%</td>
  <td class="num" data-sort="${d.pagesConfirmed}">${coverage(d)}</td>
  <td class="bug-meta">${esc(d.categories.join(', '))}</td>
</tr>`;
        })
        .join('\n');
      return `<h3>${esc(cat)}</h3>
<table class="sortable">
<caption>${t('@cat technologies detected on @domain, @week.', { '@cat': esc(cat), '@domain': esc(target.domain), '@week': esc(summary.week) })}</caption>
<thead><tr><th scope="col">${t('Technology')}</th><th scope="col">${t('Confidence')}</th><th scope="col">${t('Coverage')}</th><th scope="col">${t('All categories')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>`;
    })
    .join('\n');

  const ranNote = techRan ? ` ${t('The technology engine ran on <strong>@ran</strong> of @scanned pages scanned this week; coverage below is the share of those @ran pages where each technology was found.', { '@ran': techRan, '@scanned': summary.pagesScanned })}` : '';
  const body = `
<h1>${esc(target.domain)}: ${t('technology stack')}</h1>
${subnav('tech')}
<p class="meta">${t('<strong>@n</strong> technologies detected in <strong>@week</strong>, using response headers, HTML meta tags, JavaScript globals, and script/link src patterns. Confidence reflects how specifically the signal identifies the technology. This is automated heuristic detection — verify before relying on results for procurement or compliance decisions.', { '@n': summary.tech.length, '@week': esc(summary.week) })}${ranNote}${downloadLinks(csvHref, summary.techJson ?? 'tech.json')}</p>
<p class="note">${t('Detection is additive across the week\'s sampled pages. Expand a technology to see example pages where it was found.')}</p>
${sections}`;
  return layout({
    title: `${target.domain} Tech Stack ${summary.week} | vital-scans`,
    page: "tech",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t("Tech stack")}</li>`,
    body,
    depth: 3,
    extraScript: SORT_SCRIPT,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/** "axe:color-contrast" -> "color-contrast (axe)" for display. */
function findingLabel(key) {
  const [engine, ...rest] = String(key).split(':');
  const id = rest.join(':');
  const engineKey = engine === 'axe' ? 'axe-core' : engine;
  const label = rulePlainLabel(engineKey, id) ?? id;
  return `${label} (${engine})`;
}

/**
 * Tech ↔ issues page: accessibility findings more common on pages running a
 * technology than on pages without it (rankAssociations). A strong pair over
 * many pages is a candidate systemic issue — a barrier that travels with a
 * CMS/theme/widget rather than with any one page's content.
 *
 * Association is not causation: the page says so, and notes that a stack of
 * technologies detected on the same pages shows the same numbers
 * (collinearity), so the implicated component still needs human confirmation.
 */
export function renderTechFindingsPage(target, summary, bugs = [], excludePatterns = []) {
  const tf = summary.techFindings;
  // Ranked here from the stored counts, so older weeks follow today's rule.
  const associations = tf?.model ? rankAssociations(tf.model, { minPages: 5, limit: 50 }) : [];
  const everywhere = tf?.model ? onNearlyEveryPage(tf.model, { minPages: 5 }) : [];
  const notCompared = everywhere.length
    ? `<p class="meta">${t('Not compared, because they run on nearly every page and leave fewer than 5 pages without them: @list.', { '@list': everywhere.map(esc).join(', ') })}</p>`
    : '';
  if (!associations.length) {
    return emptyCriterionPage(target, summary, { active: 'tech-findings', label: 'Technology ↔ issues', message: 'No finding was at least 1.5 times as common on pages running a technology as on pages without it this week. A technology needs at least 5 pages with it and 5 without it to be compared.', extra: notCompared });
  }
  const model = tf.model;

  // Each finding's full report (pages, elements, fix) is on the Accessibility
  // page, which renders an anchor for every finding left after exclusions.
  const bugByFinding = new Map();
  for (const b of filterBugsByExclusion(bugs, excludePatterns)) {
    const key = `${b.engine_key === 'axe-core' ? 'axe' : b.engine_key}:${b.rule_id}`;
    if (b.instance_id && !bugByFinding.has(key)) bugByFinding.set(key, b.instance_id);
  }
  const findingCell = (key) => {
    const id = bugByFinding.get(key);
    return id ? `<a href="${esc(pageHref('accessibility', id))}">${esc(findingLabel(key))}</a>` : esc(findingLabel(key));
  };
  const share = (n, of) => `<td class="num" data-sort="${n / of}">${t('@n of @of (@pct%)', { '@n': nf(n), '@of': nf(of), '@pct': Math.round((100 * n) / of) })}</td>`;

  // Associations come strongest first, so each technology's first is its strongest.
  const byTech = new Map();
  for (const a of associations) {
    if (!byTech.has(a.tech)) byTech.set(a.tech, []);
    byTech.get(a.tech).push(a);
  }

  const sections = [...byTech]
    .map(([tech, rows]) => `<h3>${esc(tech)} <span class="bug-meta">${t('@n pages', { '@n': nf(model.tech[tech]) })}</span></h3>
<table class="sortable">
<caption>${t('Findings at least 1.5 times as common on pages running @tech as on pages without it.', { '@tech': esc(tech) })}</caption>
<thead><tr>
  <th scope="col">${t('Finding')}</th>
  <th scope="col" class="num">${t('Pages with @tech', { '@tech': esc(tech) })}</th>
  <th scope="col" class="num">${t('Pages without it')}</th>
  <th scope="col" class="num">${t('Times as common (95% CI)')}</th>
</tr></thead>
<tbody>${rows.map((a) => `<tr>
  <th scope="row">${findingCell(a.finding)}</th>
  ${share(a.pairPages, a.techPages)}
  ${share(a.withoutFindingPages, a.withoutPages)}
  <td class="num" data-sort="${a.ratio ?? 1e9}">${a.ratio == null ? t('only with it') : a.ci_low == null ? `${a.ratio.toFixed(1)}×` : t('@ratio× (95% CI @low–@high)', { '@ratio': a.ratio.toFixed(1), '@low': a.ci_low.toFixed(1), '@high': a.ci_high.toFixed(1) })}</td>
</tr>`).join('\n')}</tbody>
</table>`)
    .join('\n');

  const body = `
<h1>${esc(target.domain)}: ${t('technology ↔ issues')}</h1>
${subnav('tech-findings')}
<p class="meta">${t('Accessibility findings that are more common on pages running a technology than on pages without it, across the @pages page(s) in <strong>@week</strong> where both technology detection and an accessibility engine ran. Each finding is compared across the pages its own engine checked, since axe and Alfa can run on different samples.', { '@pages': nf(model.pages), '@week': esc(summary.week) })}</p>
<p class="meta">${t('<strong>Times as common</strong> compares the two groups: the share of pages with the technology that have the finding, divided by the share of pages without it that have it. 1× means no difference; 2× means twice as common. “Only with it” means no page without the technology had the finding. A finding is listed when it is at least 1.5 times as common, its approximate 95% interval excludes no difference, and it is on at least 5 pages with the technology. Only technologies with at least 5 pages each way are compared.')}</p>
<p class="meta">${t('The interval is an approximate risk-ratio interval (Katz log method). A pair whose interval includes 1 is compatible with no association and is suppressed, even when its point estimate is above 1.5. This is exploratory: it does not control for confounding technologies, page type or traffic.')}</p>
${notCompared}
<p class="note">${t('This is an <em>association</em>, not proof of cause. Technologies detected on the same pages (e.g. a CMS, its host, and its language) show the same numbers, and the listing cannot tell which one in such a stack is responsible. Treat strong pairs as leads for a human to confirm — a barrier that recurs with the same technology, especially across multiple sites, is likely a bug in that technology rather than in any one page\'s content.')}</p>
<p class="meta">${t('Each finding links to its full report on the Accessibility page: the pages it is on, the failing elements and how to fix them.')}</p>
${sections}`;
  return layout({
    title: `${target.domain} Tech ↔ Issues ${summary.week} | vital-scans`,
    page: "tech-findings",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t("Tech ↔ issues")}</li>`,
    body,
    depth: 3,
    extraScript: SORT_SCRIPT,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * Third parties page: every third-party vendor (registrable domain) serving
 * resources to the site, with its load cost (median bytes/requests/duration
 * per page it appears on), whether it serves JavaScript, how widely it's
 * deployed, and what share of the pages carrying it also had an accessibility
 * finding. Third-party JS is easy to add and frequently degrades a page; this
 * makes the cost visible. New-this-week vendors are flagged from the ledger.
 *
 * The finding share is an association, not proof of cause — a vendor on heavy
 * pages will co-occur with findings without causing them. The rigorous causal
 * test (blocked-load comparison) is a separate, heavier mode.
 */
export function renderThirdPartyPage(target, summary, csvHref) {
  const tp = summary.thirdParty;
  if (!tp || !tp.vendors?.length) {
    return emptyCriterionPage(target, summary, { active: 'third-party', label: 'Third parties', message: 'No third-party origins were recorded on this week\'s sampled pages (the third-party engine is sampled; some weeks have none).' });
  }
  const dlLink = csvHref ? ` · <a href="${esc(csvHref)}">${t('Download CSV')}</a>` : '';

  const rows = tp.vendors
    .map((v) => {
      const isNew = v.firstSeen && v.firstSeen === summary.week;
      const findingShare = v.pages ? Math.round((100 * v.pagesWithFindings) / v.pages) : 0;
      return `<tr>
  <th scope="row">${esc(v.origin)}${isNew ? ` <span class="bug-meta">${t('new')}</span>` : ''}${v.isScriptVendor ? ' <span class="wcag-badge">JS</span>' : ''}</th>
  <td class="num" data-sort="${v.pages}">${v.pages}</td>
  <td class="num" data-sort="${v.medianBytes}">${kb(v.medianBytes)}</td>
  <td class="num" data-sort="${v.medianRequests}">${v.medianRequests}</td>
  <td class="num" data-sort="${v.medianDurationMs}">${v.medianDurationMs} ${t('ms')}</td>
  <td class="num" data-sort="${findingShare}">${findingShare}%</td>
</tr>`;
    })
    .join('\n');

  const scriptVendors = tp.vendors.filter((v) => v.isScriptVendor).length;
  const body = `
<h1>${esc(target.domain)}: ${t('third parties')}</h1>
${subnav('third-party')}
<p class="meta">${t('Third-party origins serving resources to <strong>@domain</strong> across the @pages page(s) measured in <strong>@week</strong>. <strong>@vendors</strong> distinct third-party domains, <strong>@scripts</strong> of them serving JavaScript (<span class="wcag-badge">JS</span>). Costs are medians per page the vendor appears on.', { '@domain': esc(target.domain), '@pages': tp.pagesScanned, '@week': esc(summary.week), '@vendors': tp.vendors.length, '@scripts': scriptVendors })}${dlLink}</p>
<p class="note">${t('Third-party JavaScript is easy to add and often reduces accessibility and performance — it injects DOM the site owner never reviewed and adds load time. "Pages w/ finding" is the share of pages carrying this vendor that also had an accessibility finding: an <em>association</em> to investigate, not proof the vendor caused it. Third parties vary per page, so a vendor on few pages may simply not have been sampled elsewhere.')}</p>
<table class="sortable">
<caption>${t('Third-party vendors on @domain, @week — sortable.', { '@domain': esc(target.domain), '@week': esc(summary.week) })}</caption>
<thead><tr>
  <th scope="col">${t('Vendor (registrable domain)')}</th>
  <th scope="col" class="num">${t('Pages')}</th>
  <th scope="col" class="num">${t('Median bytes')}</th>
  <th scope="col" class="num">${t('Median requests')}</th>
  <th scope="col" class="num">${t('Median load')}</th>
  <th scope="col" class="num">${t('Pages w/ finding')}</th>
</tr></thead>
<tbody>${rows}</tbody>
</table>
`;
  return layout({
    title: `${target.domain} Third Parties ${summary.week} | vital-scans`,
    page: "third-party",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t("Third parties")}</li>`,
    body,
    depth: 3,
    extraScript: SORT_SCRIPT,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * Images page: per-page alt-text coverage summary and a table of all
 * images found during the week's scan, with their alt text, dimensions,
 * and lazy-loading attributes. Links to the images.csv download.
 */
// Human label + explanation for each alt-text verdict.
const ALT_VERDICT_INFO = {
  MISSING: ['Missing alt', 'No alt attribute — a screen reader may announce the filename.'],
  FILENAME: ['Filename as alt', 'The alt text looks like a filename (e.g. hero_1234.jpg), not a description.'],
  SUSPICIOUS: ['Redundant / meaningless', 'Phrases like "image of…" or bare values like "photo" add nothing.'],
  TOO_SHORT: ['Too short', 'A single character or word unlikely to convey the image\'s meaning.'],
  TOO_LONG: ['Too long', 'So long it probably belongs in a caption or a separate description.'],
  DECORATIVE: ['Decorative', 'alt="" or aria-hidden — intentionally not announced. Not a problem.'],
  GOOD: ['Looks good', 'Present, plausible, no red flags (still worth a human spot-check).'],
};
const ALT_VERDICT_ORDER = ['MISSING', 'FILENAME', 'SUSPICIOUS', 'TOO_SHORT', 'TOO_LONG', 'GOOD', 'DECORATIVE'];

export function renderImagesPage(target, summary, csvHref) {
  const img = summary.images;
  if (!img) {
    return emptyCriterionPage(target, summary, { active: 'images', label: 'Image inventory', message: 'No images were inventoried on this week\'s sampled pages.' });
  }
  const links = [
    csvHref ? `<a href="${esc(csvHref)}">CSV</a>` : '',
    summary.imagesJson ? `<a href="${esc(summary.imagesJson)}">JSON</a>` : '',
  ].filter(Boolean).join(' · ');
  const dlLink = links ? ` ${t('Download:')} ${links}.` : '';
  const pct = (n) => img.totalImages ? `${Math.round((n / img.totalImages) * 100)}%` : '0%';

  const statsTable = `<table class="stats-table">
<caption>${t('Image alt-text coverage across @n page(s) scanned in @week.', { '@n': img.pagesScanned, '@week': esc(summary.week) })}</caption>
<thead><tr><th scope="col">${t('Category')}</th><th scope="col" class="num">${t('Count')}</th><th scope="col" class="num">${t('Share')}</th></tr></thead>
<tbody>
<tr><th scope="row">${t('Total image occurrences')}</th><td class="num">${img.totalImages}</td><td class="num">—</td></tr>
<tr><th scope="row">${t('Unique images')}</th><td class="num">${img.uniqueImages ?? '—'}</td><td class="num">—</td></tr>
<tr><th scope="row">${t('Has alt text')}</th><td class="num">${img.withAlt}</td><td class="num">${pct(img.withAlt)}</td></tr>
<tr><th scope="row">${t('Decorative (alt="")')}</th><td class="num">${img.decorative}</td><td class="num">${pct(img.decorative)}</td></tr>
<tr><th scope="row">${t('Missing alt attribute')}</th><td class="num">${img.missingAlt}</td><td class="num">${pct(img.missingAlt)}</td></tr>
</tbody>
</table>`;

  // Alt-text quality summary (counted over unique images).
  const verdicts = img.altVerdicts ?? {};
  const totalUnique = img.uniqueImages || 1;
  const qualityRows = ALT_VERDICT_ORDER
    .filter((v) => verdicts[v])
    .map((v) => {
      const [label, expl] = ALT_VERDICT_INFO[v];
      const cls = (v === 'GOOD' || v === 'DECORATIVE') ? '' : ' class="error"';
      return `<tr><th scope="row"${cls}>${esc(t(label))}</th><td class="num">${verdicts[v]}</td><td class="num">${Math.round((100 * verdicts[v]) / totalUnique)}%</td><td>${esc(t(expl))}</td></tr>`;
    })
    .join('\n');
  const qualitySection = qualityRows ? `<section aria-labelledby="h-images-quality">
${heading('h-images-quality', t('Alt-text quality'))}
<p class="meta">${t('Beyond present-vs-missing, each unique image\'s alt text is classified for quality. Filenames, redundant phrasing ("image of…"), and too-short or too-long values are technically present but unhelpful — the cases a human should rewrite. Decorative and "looks good" are not problems.')}</p>
<table>
<caption>${t('Alt-text quality across @n unique image(s).', { '@n': img.uniqueImages })}</caption>
<thead><tr><th scope="col">${t('Verdict')}</th><th scope="col">${t('Images')}</th><th scope="col">${t('Share')}</th><th scope="col">${t('What it means')}</th></tr></thead>
<tbody>${qualityRows}</tbody>
</table>
</section>` : '';

  // Deduplicated images table using the reusable sortableTable helper.
  const tableCols = [
    { label: 'Image URL' },
    { label: 'Alt text' },
    { label: 'Alt verdict' },
    { label: 'Loading' },
    { label: 'Size', num: true },
    { label: 'Pages', num: true },
    { label: 'Occurrences', num: true },
  ];

  const tableRows = (img.uniqueImageList ?? []).slice(0, 500).map((u) => {
    const altCell = u.altVerdict === 'MISSING'
      ? `<span class="error">${t('missing')}</span>`
      : u.altVerdict === 'DECORATIVE'
        ? `<em>${t('decorative')}</em>`
        : esc(u.alt ?? '');
    const [vlabel] = ALT_VERDICT_INFO[u.altVerdict] ?? [u.altVerdict];
    const vCls = (u.altVerdict === 'GOOD' || u.altVerdict === 'DECORATIVE') ? 'bug-meta' : 'error';
    const inconsistent = (u.altCount ?? 1) > 1 ? ` <span class="bug-meta">${t('@n alt variants', { '@n': u.altCount })}</span>` : '';
    const loadingVal = u.loading ?? '—';

    return [
      { html: urlCell(u.src), sort: u.src },
      { html: altCell + inconsistent, sort: u.alt ?? '' },
      { html: `<span class="${vCls}">${esc(t(vlabel))}</span>`, sort: u.altVerdict },
      { html: esc(loadingVal), sort: loadingVal },
      { html: u.bytes != null ? kb(u.bytes) : '—', sort: u.bytes ?? 0 },
      { html: String(u.pages ?? 1), sort: u.pages ?? 1 },
      { html: String(u.occurrences), sort: u.occurrences },
    ];
  });

  const detailTable = sortableTable(
    t('Up to 500 unique image occurrences from @n page(s) scanned, most-reused first.', { '@n': img.pagesScanned }),
    tableCols,
    tableRows
  );

  const body = `
<h1>${esc(target.domain)}: ${t('image inventory')}</h1>
${subnav('images')}
<p class="meta">${t('Unique images encountered on scanned pages in <strong>@week</strong>, deduplicated by URL and Alt — the same image reused across pages with the same explanation is one row. Images with alternate captions are split into separate rows.', { '@week': esc(summary.week) })} ${dlLink}</p>
${statsTable}
${qualitySection}
<section aria-labelledby="h-images-detail">
${heading('h-images-detail', t('Image detail'))}
${detailTable}
</section>`;
  return layout({
    title: `${target.domain} Images ${summary.week} | vital-scans`,
    page: "images",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t("Images")}</li>`,
    body,
    depth: 3,
    extraScript: SORT_SCRIPT,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

const PDF_COLUMNS = [
  ['tagged', 'Tagged'],
  ['title', 'Title'],
  ['language', 'Language'],
  ['bookmarks', 'Bookmarks'],
  ['figuresAlt', 'Figure alt text'],
  ['headings', 'Headings'],
  ['lists', 'Lists'],
  ['tables', 'Tables'],
  ['forms', 'Forms'],
];

function pdfFileCell(url, title) {
  let name = url;
  try {
    name = decodeURIComponent(new URL(url).pathname.split('/').pop() || url);
  } catch { /* keep the URL */ }
  return `<a class="url" href="${esc(url)}" title="${esc(url)}">${esc(name)}</a>${title ? `<br><span class="bug-meta">${esc(title)}</span>` : ''}`;
}

function pdfVerdictCell(v) {
  if (v === 'pass') return { html: esc(t('Pass')), sort: 1 };
  if (v === 'fail') return { html: `<span class="error">${esc(t('Fail'))}</span>`, sort: 0 };
  return { html: `<span class="bug-meta">${esc(t('n/a'))}</span>`, sort: 2 };
}

const shortDate = (iso) => (iso ? String(iso).slice(0, 10) : '—');

/**
 * PDFs page: the site's own PDFs as checked by pdf-crawler in the pdf-audit
 * workflow (`view` is pdfReportView() from src/lib/pdf-audit.js), modelled on
 * pdf-crawler's own reports: summary counts, then every check per PDF as
 * text. `view` is null on older weeks: results are current, not per week.
 */
export function renderPdfsPage(target, summary, view, csvHref = null) {
  const active = { active: 'pdfs', label: 'PDFs' };
  if (!view) {
    return emptyCriterionPage(target, summary, { ...active, message: 'PDF check results are on the latest week\'s PDFs page; they describe each PDF as last checked, not as of this week.' });
  }
  const howToRun = view.enabled
    ? t('Up to @n PDF(s) are checked each day, newest first.', { '@n': target.pdfAudit?.perRun ?? 25 })
    : t('Checks are off for this site. To check its latest 25 PDFs, run <strong>Actions → pdf-audit</strong> with this domain, or set <code>pdf_audit: { enabled: true }</code> in <code>config/targets.yml</code> to check them daily.');
  const otherNote = view.otherCount
    ? `<p class="meta">${t('@n linked PDF(s) are on other organisations\' sites and are not checked: @hosts.', { '@n': nf(view.otherCount), '@hosts': view.otherHosts.slice(0, 8).map((h) => `${esc(h.host)} (${nf(h.count)})`).join(', ') + (view.otherHosts.length > 8 ? ', …' : '') })}</p>`
    : '';
  if (!view.found) {
    return emptyCriterionPage(target, summary, { ...active, message: 'No PDF on this site\'s own domain has been found by the scans yet.', extra: otherNote });
  }
  if (!view.counts.checked && !view.counts.errors) {
    return emptyCriterionPage(target, summary, {
      ...active,
      message: 'None of this site\'s PDFs has been checked yet.',
      extra: `<p class="meta">${t('@n PDF(s) on the site\'s own domain are waiting.', { '@n': nf(view.waiting) })} ${howToRun}</p>${otherNote}`,
    });
  }

  const ref = view.checker?.ref ? ` (<code>${esc(String(view.checker.ref).slice(0, 7))}</code>)` : '';
  const dl = csvHref ? ` ${t('Download:')} <a href="${esc(csvHref)}">CSV</a>.` : '';
  const tiles = `<dl class="ledger">
${statTile('PDFs found', nf(view.found))}
${statTile('Checked', nf(view.counts.checked))}
${statTile('Pass every check', nf(view.counts.accessible))}
${statTile('Issues found', nf(view.counts.issues))}
${statTile('Could not check', nf(view.counts.errors))}
${statTile('Waiting', nf(view.waiting))}
</dl>`;

  const shown = view.checked.slice(0, 500);
  const cols = [
    { label: 'File' },
    { label: 'Result' },
    ...PDF_COLUMNS.map(([, label]) => ({ label })),
    { label: 'Pages', num: true },
    { label: 'Published' },
    { label: 'Linked from' },
    { label: 'Checked' },
  ];
  const rows = shown.map((r) => {
    const failed = PDF_COLUMNS.filter(([k]) => r.report.checks?.[k] === 'fail').length;
    const result = r.report.accessible
      ? { html: esc(t('Passes')), sort: 0 }
      : { html: `<span class="error">${esc(t('Issues found'))}</span>`, sort: 1 + failed };
    return [
      { html: pdfFileCell(r.url, r.report.title), sort: r.url },
      result,
      ...PDF_COLUMNS.map(([k]) => pdfVerdictCell(r.report.checks?.[k])),
      { html: r.report.pages != null ? nf(r.report.pages) : '—', sort: r.report.pages ?? 0 },
      { html: esc(r.report.published ?? '—'), sort: r.report.published ?? '' },
      { html: r.linkedFrom ? urlCell(r.linkedFrom) : '—', sort: r.linkedFrom ?? '' },
      { html: esc(shortDate(r.checkedAt)), sort: r.checkedAt ?? '' },
    ];
  });
  // Fifteen columns overflow a narrow screen: the table scrolls inside a
  // focusable, named region, so it scrolls from the keyboard too.
  const checkedSection = shown.length ? `<section aria-labelledby="h-pdfs-checked">
${heading('h-pdfs-checked', t('Checked PDFs'))}
<div class="table-scroll" role="region" aria-label="${esc(t('Table of checked PDFs'))}" tabindex="0">
${sortableTable(
    shown.length < view.checked.length
      ? t('The @shown of @total checked PDFs with the most failed checks; the CSV has every one.', { '@shown': nf(shown.length), '@total': nf(view.checked.length) })
      : t('@n checked PDF(s), most failed checks first.', { '@n': nf(shown.length) }),
    cols,
    rows,
  )}
</div>
</section>` : '';

  const errorsSection = view.errors.length ? `<section aria-labelledby="h-pdfs-errors">
${heading('h-pdfs-errors', t('PDFs that could not be checked'))}
<div class="table-scroll" role="region" aria-label="${esc(t('Table of PDFs that could not be checked'))}" tabindex="0">
<table>
<caption>${t('@n PDF(s) and why. Each is tried again in a later week, up to three times.', { '@n': nf(view.errors.length) })}</caption>
<thead><tr><th scope="col">${t('File')}</th><th scope="col">${t('Reason')}</th><th scope="col">${t('Linked from')}</th><th scope="col" class="num">${t('Attempts')}</th><th scope="col">${t('Last tried')}</th></tr></thead>
<tbody>${view.errors.slice(0, 500).map((e) => `<tr><th scope="row">${pdfFileCell(e.url)}</th><td>${esc(e.error)}</td><td>${e.linkedFrom ? urlCell(e.linkedFrom) : '—'}</td><td class="num">${nf(e.attempts)}</td><td>${esc(shortDate(e.checkedAt))}</td></tr>`).join('\n')}</tbody>
</table>
</div>
</section>` : '';

  const body = `
<h1>${esc(target.domain)}: ${t('PDFs')}</h1>
${subnav('pdfs')}
<p class="meta">${t('PDFs linked from this site\'s pages and hosted on its own domain, checked with <a href="https://github.com/mgifford/pdf-crawler">pdf-crawler</a>@ref: tagging, title, language, bookmarks, figure alt text, headings, lists, tables and forms.', { '@ref': ref })}${dl}</p>
<p class="note">${t('Automated checks find some problems, not all. A PDF that passes them still needs a person to check it, for example with a screen reader. "n/a" means the PDF has nothing that check applies to.')}</p>
${tiles}
<p class="meta">${view.waiting ? `${t('@n PDF(s) are waiting for a check.', { '@n': nf(view.waiting) })} ` : ''}${howToRun}</p>
${otherNote}
${checkedSection}
${errorsSection}`;
  return layout({
    title: `${target.domain} PDFs ${summary.week} | vital-scans`,
    page: 'pdfs',
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t('PDFs')}</li>`,
    body,
    depth: 3,
    extraScript: SORT_SCRIPT,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * Compact accounting for the archive page. These are deliberately different
 * quantities: weekly summaries, archive objects and discovered observations
 * are not interchangeable.
 */
function archiveAccounting(archiveIndex, observationSummary, summaryWeeks) {
  const counts = archiveIndex?.counts ?? {};
  const observations = observationSummary ?? {};
  return `<section aria-labelledby="h-archive-accounting">
${heading('h-archive-accounting', t('What is preserved'), 2)}
<ul>
  <li>${t('Weekly summaries: @n', { '@n': summaryWeeks })}</li>
  <li>${t('Available archives: @available · expired: @expired · incomplete: @incomplete · missing: @missing', {
    '@available': counts.available ?? 0,
    '@expired': counts.expired ?? 0,
    '@incomplete': counts.incomplete ?? 0,
    '@missing': counts.missing ?? 0,
  })}</li>
  <li>${t('Discovered URLs: @total · never scanned: @never · stale successes: @stale · clean for automated engines: @clean', {
    '@total': observations.total_urls ?? 0,
    '@never': observations.never_scanned ?? 0,
    '@stale': observations.stale ?? 0,
    '@clean': observations.clean_without_automated_findings ?? 0,
  })}</li>
</ul>
<p class="meta">${t('“Clean” means no axe or Alfa finding was recorded, not that the page conforms. Stale evidence and archived results are historical, not live.')}</p>
</section>`;
}

/**
 * Archive page: every retained ISO-week report for a domain, newest
 * first, with key metrics and a week-over-week comparison. Lets reviewers
 * jump back to W24 etc. Lives at the domain's latest-week directory and
 * links into each week's own report folder.
 */
export function renderArchivePage(target, series, latestWeek, archiveIndex = null, observationSummary = null) {
  if (!series || series.length === 0) return null;
  const scoreFormat = target.display?.score_format ?? 'percent';
  const ordered = [...series].reverse(); // newest first
  const archiveByWeek = new Map((archiveIndex?.archives ?? []).map((entry) => [entry.week, entry]));
  const STATE_LABELS = {
    available: t('Available'),
    expired: t('Expired'),
    incomplete: t('Incomplete'),
    missing: t('No archive'),
  };
  const rows = ordered
    .map((s) => {
      const sc = scoreFor(s);
      const archive = archiveByWeek.get(s.week);
      const state = archive?.state ?? 'missing';
      const stateLabel = STATE_LABELS[state] ?? STATE_LABELS.missing;
      return `<tr>
  <th scope="row"><a href="../${esc(s.week)}/index.html">${esc(s.week)}</a></th>
  <td class="num">${fmtA11yGrade(sc, scoreFormat)}</td>
  <td class="num">${s.pagesAudited ?? s.pagesScanned}</td>
  <td class="num">${fmtMedian(s.axe.medianViolations)}</td>
  <td class="num">${fmtMedian(s.alfa.medianFailures)}</td>
  <td>${stateLabel} <a href="../${esc(s.week)}/evidence.html">${t('Evidence details')}</a></td>
</tr>`;
    })
    .join('\n');
  const body = `
<h1>${esc(target.domain)}: ${t('report archive')}</h1>
${subnav('archive')}
<p class="meta">${t('Every recorded ISO week for this site, newest first. The dashboard headline uses a rolling last-7-days window; these are the full per-week reports for week-over-week comparison. Archive state comes from the verified archive index; expiry never removes the weekly summary or findings.')}</p>
<table>
<caption>${t('Weekly reports for @domain (@n weeks).', { '@domain': esc(target.domain), '@n': series.length })}</caption>
<thead><tr><th scope="col">${t('Week')}</th><th scope="col" class="num">${t('Score')}</th><th scope="col" class="num">${t('Pages audited')}</th><th scope="col" class="num">${t('Median axe / page')}</th><th scope="col" class="num">${t('Median Alfa / page')}</th><th scope="col">${t('Raw evidence')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>
${archiveAccounting(archiveIndex, observationSummary, series.length)}
`;
  return layout({
    title: `${target.domain} archive | vital-scans`,
    page: "archive",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="../${esc(latestWeek)}/index.html">${esc(target.domain)}</a></li><li aria-current="page">${t('Archive')}</li>`,
    body,
    depth: 3,
    apiFinding: { key: target.key, week: latestWeek },
    target,
  });
}

/**
 * Per-week raw-evidence status. This is a static tombstone/explanation page,
 * never a redirect: an expired or missing archive must not silently send a
 * reader to a newer finding.
 */
export function renderArchiveEvidencePage(target, summary, archive, latestWeek) {
  const state = archive?.state ?? 'missing';
  const labels = {
    available: t('Verified archive available'),
    expired: t('Archive expired'),
    incomplete: t('Archive incomplete'),
    missing: t('No verified archive recorded'),
  };
  let detail;
  if (state === 'available') {
    detail = `<p>${t('A verified archive is recorded for this week. The weekly summary and findings remain available even if the raw archive later expires.')}</p>
<p>${t('Archive key:')} <code>${esc(archive.key)}</code></p>
${archive.public_url ? `<p><a href="${esc(archive.public_url)}" rel="external">${t('Download the evidence archive (ZIP)')}</a></p>` : `<p>${t('The archive is held in the operator-configured backend. Download links are not public.')}</p>`}
<p class="meta">${t('SHA-256:')} <code>${esc(archive.zip_sha256 ?? '')}</code></p>
<p class="meta">${t('Archive published:')} ${archive.published_at ? `<time datetime="${esc(archive.published_at)}">${esc(archive.published_at.slice(0, 10))}</time>` : t('unknown')} · ${t('Last verified:')} ${archive.verified_at ? `<time datetime="${esc(archive.verified_at)}">${esc(archive.verified_at.slice(0, 10))}</time>` : t('not recorded')} · ${t('Expires:')} ${archive.expires_at ? `<time datetime="${esc(archive.expires_at)}">${esc(archive.expires_at.slice(0, 10))}</time>` : t('never (indefinite)')}</p>`;
  } else if (state === 'expired') {
    detail = `<p>${t('The raw evidence archive has expired under the configured retention policy. Weekly summaries, findings and provenance remain available, but the original page records cannot be downloaded from this archive.')}</p>
<p>${t('Expiry does not mean the finding was fixed, and this page does not redirect to a newer finding.')}</p>
${archive.expires_at ? `<p class="meta">${t('Expired after:')} <time datetime="${esc(archive.expires_at)}">${esc(archive.expires_at.slice(0, 10))}</time></p>` : ''}`;
  } else if (state === 'incomplete') {
    detail = `<p>${t('The archive is incomplete because one or more deduplication dependencies could not be resolved. It is not a preservation claim and must not be used as the sole basis for deleting source data.')}</p>`;
  } else {
    detail = `<p>${t('No verified archive is recorded for this week. The weekly summary and findings remain available, but raw page detail may have been pruned.')}</p>
<p>${t('This page is not a redirect; it explains what remains and what is unavailable.')}</p>`;
  }
  const body = `
<h1>${esc(target.domain)}: ${esc(summary.week)} ${t('raw evidence')}</h1>
${subnav('archive')}
<section aria-labelledby="h-evidence-status">
${heading('h-evidence-status', labels[state] ?? labels.missing, 2)}
${detail}
</section>
<section aria-labelledby="h-evidence-report">
${heading('h-evidence-report', t('Weekly report and provenance'), 2)}
<ul>
  <li><a href="index.html">${t('Weekly report for @week', { '@week': summary.week })}</a></li>
  <li><a href="accessible.html">${t('Accessibility findings for @week', { '@week': summary.week })}</a></li>
  <li><a href="archive.html">${t('All weeks and archive states')}</a></li>
</ul>
<p class="meta">${t('This page describes archived evidence; it is not a conformance claim and does not replace the canonical finding.')}</p>
</section>`;
  return layout({
    title: `${target.domain} ${summary.week} evidence | vital-scans`,
    page: 'evidence',
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="../${esc(latestWeek)}/index.html">${esc(target.domain)}</a></li><li aria-current="page">${t('Raw evidence')}</li>`,
    body,
    depth: 3,
    target,
  });
}

// Historical-comparison snapshot (issue #180 WP4): the latest week's headline
// numbers against fixed look-back windows (4 / 13 / 52 weeks ago), so a reader
// can see "how does now compare to a month / quarter / year ago" at a glance.
// Static and no-JS; only windows the history actually reaches are shown, and a
// metric row is skipped when the latest week has no value for it.
function historyComparison(series) {
  if (series.length < 2) return '';
  const latest = series[series.length - 1];
  const passRate = (checks) => {
    const tot = checks.reduce((a, c) => a + c.total, 0);
    return tot ? Math.round((checks.reduce((a, c) => a + c.pass, 0) / tot) * 100) : null;
  };
  const METRICS = [
    { label: 'Median page weight (KB)', pick: (s) => (s.sustainability ? Math.round(s.sustainability.medianBytes / 1024) : null), goodWhenDown: true, unit: ' KB' },
    { label: 'Reading ease (Flesch)', pick: (s) => s.plainLanguage?.medianReadingEase ?? null, goodWhenDown: false },
    { label: 'Standards checks passing (%)', pick: (s) => (s.standards?.checks?.length ? passRate(s.standards.checks) : null), goodWhenDown: false, unit: '%' },
  ];
  const WINDOWS = [4, 13, 52].filter((w) => series.length > w);
  if (WINDOWS.length === 0) return '';

  const head = `<tr><th scope="col">${t('Measure')}</th><th scope="col" class="num">${t('Now')}</th>${WINDOWS
    .map((w) => `<th scope="col" class="num">${t('vs @n wk ago', { '@n': w })}</th>`).join('')}</tr>`;
  const rows = METRICS.map((m) => {
    const now = m.pick(latest);
    if (now == null) return '';
    const unit = m.unit ?? '';
    const cells = WINDOWS.map((w) => {
      const then = m.pick(series[series.length - 1 - w]);
      if (then == null) return `<td class="num">${t('n/a')}</td>`;
      const d = now - then;
      return `<td class="num">${d === 0 ? `<span class="delta same">${t('no change')}</span>` : delta(d, { goodWhenDown: m.goodWhenDown, unit })}</td>`;
    }).join('');
    return `<tr><th scope="row">${esc(t(m.label))}</th><td class="num">${esc(String(now))}${esc(unit)}</td>${cells}</tr>`;
  }).filter(Boolean).join('');
  if (!rows) return '';

  return `<section aria-labelledby="h-history-compare">
${heading('h-history-compare', t('How the latest week compares'), 2)}
<table class="trend-compare">
<caption>${t('Latest week (@week) vs. earlier look-back windows.', { '@week': esc(latest.week) })} <span class="bug-meta">${t('positive/negative is relative to each measure — coloured by better or worse')}</span></caption>
<thead>${head}</thead>
<tbody>${rows}</tbody>
</table>
</section>`;
}

/**
 * History & Trends page (issue #180): the per-domain home for longitudinal
 * analysis, so the weekly overview can stay focused on "what changed this
 * week". WP2 relocates the multi-week trend charts here from the overview:
 * the axe severity trend ("Accessible?") and the Lighthouse category trend
 * ("Fast?"). WP3 adds single-metric trend charts for the remaining outcome
 * areas — Sustainable? (page weight, requests, CO₂), Findable? (reading ease,
 * grade, words), and Trustworthy? (technologies, standards & security pass
 * rates) — each emitted only when it has two weeks of data. Always written
 * for every week so the subnav link never 404s, with an empty state before
 * there are two weeks to compare. `series` is the full weekly summary history.
 */
export function renderHistoryPage(target, series, week) {
  const weeks = series.length;
  const firstWeek = series[0]?.week;
  const traj = trajectory(series);

  // Charts render empty ('') with fewer than two weeks or no data; fall back
  // to a per-section empty state so the section headings stay stable.
  const noData = `<p class="note">${t('No trend data yet for this area.')}</p>`;
  const severityChart = severityTrendChart(series) || noData;
  const lighthouseChart = weeks > 1
    ? `${lighthouseCategoryTrendChart(series) || noData}
<p class="note">${t('Lighthouse trend points are based on sampled pages and can vary week-to-week depending on which pages were sampled.')}</p>`
    : noData;

  // Single-metric trend charts for the remaining outcome areas (WP3). Every
  // metric already lives in each week's summary, so this is pure extraction:
  // only emit a chart when a metric has at least two weeks of real data.
  const chartIf = (label, pick, opts = {}) => {
    const pts = trendPoints(series, pick).filter((p) => p.value != null);
    return pts.length >= 2 ? lineChart(t(label), pts, opts) : '';
  };
  const passRate = (checks) => {
    const tot = checks.reduce((a, c) => a + c.total, 0);
    return tot ? Math.round((checks.reduce((a, c) => a + c.pass, 0) / tot) * 100) : null;
  };

  const sustainableGroup = chartGroup('h-history-sustainable', t('Sustainable? — page weight, requests & carbon over time'), 2, [
    chartIf('Median page weight (KB)', (s) => (s.sustainability ? Math.round(s.sustainability.medianBytes / 1024) : null), { unit: ' KB' }),
    chartIf('Median requests per page', (s) => s.sustainability?.medianRequests ?? null),
    chartIf('Mean CO₂ per page (g)', (s) => s.sustainability?.meanCo2g ?? null, { unit: ' g' }),
  ]);
  const findableGroup = chartGroup('h-history-findable', t('Findable? — readability over time'), 2, [
    chartIf('Reading ease (Flesch)', (s) => s.plainLanguage?.medianReadingEase ?? null, { lowerIsBetter: false }),
    chartIf('Reading grade (Flesch-Kincaid)', (s) => s.plainLanguage?.medianGrade ?? null),
    chartIf('Words per page (median)', (s) => s.plainLanguage?.medianWordsPerPage ?? null, { neutral: true }),
  ]);
  const trustworthyGroup = chartGroup('h-history-trustworthy', t('Trustworthy? — technology & standards over time'), 2, [
    chartIf('Technologies detected', (s) => s.tech?.length ?? null, { neutral: true }),
    chartIf('Standards checks passing (%)', (s) => (s.standards?.checks?.length ? passRate(s.standards.checks) : null), { unit: '%', lowerIsBetter: false }),
    chartIf('Security checks passing (%)', (s) => (s.security?.total ? Math.round((s.security.passed / s.security.total) * 100) : null), { unit: '%', lowerIsBetter: false }),
  ]);
  const moreGroups = [sustainableGroup, findableGroup, trustworthyGroup].filter(Boolean).join('\n');

  const title = esc(t('History & Trends'));
  const body = `
<h1>${esc(target.domain)}: ${title}</h1>
${subnav('history')}
<p class="meta">${t('How this site has changed over time. The <a href="index.html">weekly overview</a> answers "what should I fix now?"; this page answers "how are we trending?"')}</p>
${weeks > 1
    ? `<p class="meta">${t('Tracking since <strong>@from</strong> — <strong>@n</strong> weeks recorded.', { '@from': esc(firstWeek), '@n': nf(weeks) })}${traj ? ` ${t('Matched-page axe score is')} <strong class="traj traj-${esc(traj.direction)}">${esc(t(traj.direction))}</strong> ${t('(@delta pts since @week; @n matched pages).', { '@delta': (traj.delta >= 0 ? '+' : '') + traj.delta, '@week': esc(traj.fromWeek), '@n': nf(traj.matchedPages) })}` : ''} ${t('Download the full trend series:')} <a href="../../../data/${esc(target.key)}/trends.csv">${t('CSV')}</a> · <a href="../../../data/${esc(target.key)}/weekly.json">${t('JSON')}</a>.</p>`
    : `<p class="note">${t('Only one week has been scanned so far. Trend charts appear here once there are at least two weeks to compare — check back after the next scan.')}</p>`}
${weeks > 1 ? historyComparison(series) : ''}
<section aria-labelledby="h-history-a11y">
${heading('h-history-a11y', t('Accessible? — severity over time'))}
${severityChart}
<p class="note">${t('Historical charts show sampled findings, not matched-page changes. See the weekly overview for comparable accessibility evidence.')}</p>
</section>
<section aria-labelledby="h-history-fast">
${heading('h-history-fast', t('Fast? — Lighthouse over time'))}
${lighthouseChart}
</section>
${moreGroups}`;
  return layout({
    title: `${target.domain} ${t('History & Trends')} ${week} | vital-scans`,
    page: 'history',
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(week)}</a></li><li aria-current="page">${title}</li>`,
    body,
    depth: 3,
    apiFinding: { key: target.key, week },
    target,
  });
}

function transferLabel(item) {
  if (!item || !Number.isFinite(item.transfer_bytes)) return t('n/a');
  if (item.pages && item.zero_transfer_pages != null && item.zero_transfer_pages >= item.pages) return t('N/A (reported 0)');
  return kb(item.transfer_bytes);
}

function performanceInvestigationsSection(summary) {
  const queue = summary.performanceInvestigations;
  if (!queue?.candidates?.length) return '';
  const rows = queue.candidates.slice(0, 15).map((candidate) => {
    const label = candidate.resource?.key ?? candidate.recommendation?.title ?? candidate.page?.url ?? candidate.id;
    const kind = candidate.resource?.type ?? candidate.category;
    const pages = candidate.resource?.pages ?? candidate.recommendation?.pages ?? 1;
    const transfer = candidate.resource ? transferLabel(candidate.resource) : t('n/a');
    return `<tr><th scope="row">${esc(label)}</th><td>${esc(kind)}</td><td class="num">${pages}</td><td class="num">${transfer}</td><td>${esc(candidate.status)}</td><td>${esc((candidate.priority_reasons ?? []).slice(0, 2).join('; '))}</td></tr>`;
  }).join('');
  return `<details class="coverage"><summary>${t('Performance investigation candidates (@n)', { '@n': queue.candidates.length })}</summary>
<p class="meta">${t('Candidates are ranked observations from stored evidence, not confirmed defects or component ownership. The table gives the evidence denominator; the list gives the hypothesis, competing explanations and proposed test.')}</p>
<table><caption>${t('Shared resources worth investigating. Page counts use sampled pages with evidence, not the whole site.')}</caption><thead><tr><th scope="col">${t('Resource')}</th><th scope="col">${t('Type')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col" class="num">${t('Network transfer (sum)')}</th><th scope="col">${t('Status')}</th><th scope="col">${t('Priority reason')}</th></tr></thead><tbody>${rows}</tbody></table>
<ul>${queue.candidates.slice(0, 5).map((candidate) => `<li><strong>${esc(candidate.hypothesis)}</strong> ${t('Alternatives:')} ${esc((candidate.alternatives ?? []).join(' ') || t('none recorded'))} <span class="bug-meta">${t('Proposed test:')} ${esc(candidate.proposed_test)}</span> <span class="bug-meta">${esc((candidate.priority_reasons ?? []).join(' · '))}</span></li>`).join('')}</ul></details>`;
}

function performanceResourcesSection(summary) {
  const r = summary.performanceResources;
  if (!r?.resources?.length) return '';
  const rows = r.resources.slice(0, 15).map((item) => `<tr><th scope="row">${esc(item.key)}</th><td>${esc(item.type)}</td><td class="num" data-sort="${item.pages}">${item.pages}</td><td class="num" data-sort="${item.transfer_bytes}">${transferLabel(item)}</td><td>${item.third_party ? t('Third party') : t('First party')}</td></tr>`).join('');
  return `<details class="coverage"><summary>${t('Shared performance resources (@n observed)', { '@n': r.total_resources })}</summary>
<p class="meta">${t('Resource Timing identity strips query strings. Page counts use the pages with this evidence, not the whole site. Presence is not a defect or a component-ownership claim.')}</p>
<table><caption>${t('Resources observed across the most sampled pages. Transfer is summed across those pages; zero can mean cache or a cross-origin measurement that the browser did not expose.')}</caption><thead><tr><th scope="col">${t('Resource')}</th><th scope="col">${t('Type')}</th><th scope="col" class="num">${t('Pages')}</th><th scope="col" class="num">${t('Network transfer (sum)')}</th><th scope="col">${t('Party')}</th></tr></thead><tbody>${rows}</tbody></table></details>`;
}

function coverageSummarySection(summary, prev, invSummary) {
  const coverage = summarizeCoverage(summary, prev, invSummary);
  if (!coverage) return '';
  const total = coverage.pages_audited ?? coverage.pages_scanned;
  const engines = coverage.engines.length
    ? coverage.engines.map((entry) => `<li><strong>${esc(entry.engine)}</strong>: ${entry.pages} page(s)${entry.share != null ? ` (${entry.share}% of fetched pages)` : ''}</li>`).join('')
    : `<li>${t('No engine coverage was recorded this week.')}</li>`;
  const known = coverage.known_urls_estimate != null
    ? `<p class="meta">${t('Known-URL estimate: @n. @note', { '@n': nf(coverage.known_urls_estimate), '@note': t(coverage.known_urls_note) })}</p>`
    : `<p class="meta">${esc(t(coverage.known_urls_note))}</p>`;
  return `<section class="coverage-summary" aria-labelledby="h-coverage-summary">
${heading('h-coverage-summary', t('How much was tested'), 2)}
<p><strong>${nf(total ?? 0)}</strong> ${t('unique page(s) audited')}${coverage.pages_scanned != null ? ` ${t('from @n fetched page(s)', { '@n': nf(coverage.pages_scanned) })}` : ''}.
${coverage.pages_attempted != null ? ` ${t('@n attempted; @s succeeded.', { '@n': nf(coverage.pages_attempted), '@s': nf(coverage.pages_succeeded ?? 0) })}` : ''}
${coverage.pages_blocked ? ` ${t('@n blocked.', { '@n': nf(coverage.pages_blocked) })}` : ''}</p>
<ul class="coverage-engines">${engines}</ul>
${coverage.stable_performance_pages != null ? `<p class="meta">${t('Performance cohort: @stable stable monitoring page(s); @rotating rotating sample page(s). Stable pages are reused for matched-page trends, not extra scans.', { '@stable': nf(coverage.stable_performance_pages), '@rotating': nf(coverage.rotating_performance_pages ?? 0) })}</p>` : ''}
${known}
${coverage.notes.length ? `<ul class="coverage-notes">${coverage.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>` : ''}
<p class="meta">${t('Coverage is not the same as conformance. A clean automated result does not prove that untested pages are accessible, and a drop in findings may reflect lower coverage.')}</p>
</section>`;
}

function comparisonReasonText(reason) {
  switch (reason) {
    case 'no_previous_week': return t('first recorded week; no earlier week to compare');
    case 'page_detail_unavailable': return t('page detail is unavailable for one of the weeks');
    case 'no_previous_results': return t('no completed result in the previous week');
    case 'no_current_results': return t('no completed result this week (the engine did not complete or was skipped)');
    case 'engine_version_unknown': return t('the engine version is not recorded for both weeks');
    case 'engine_version_changed': return t('the engine version changed between the weeks');
    case 'no_matched_pages': return t('no URL has completed results in both weeks');
    default: return reason ?? t('comparison unavailable');
  }
}

function comparisonEngineStatus(engine, result) {
  const label = engine === 'axe' ? 'axe-core' : 'Alfa';
  if (!result) return '';
  if (result.status === 'comparable') {
    const version = result.current_versions?.[0] ?? t('not recorded');
    return `<p class="note"><strong>${esc(label)}</strong> — ${t('comparable: @n matched page(s); engine version @version unchanged.', { '@n': nf(result.matched_pages), '@version': esc(version) })}</p>`;
  }
  let detail = comparisonReasonText(result.reason);
  if (result.reason === 'engine_version_changed') {
    detail += ` (${esc((result.previous_versions ?? []).join(', ') || t('not recorded'))} → ${esc((result.current_versions ?? []).join(', ') || t('not recorded'))})`;
  }
  return `<p class="note"><strong>${esc(label)} — ${t('not comparable')}</strong>: ${esc(detail)}. ${t('@matched matched page(s); @previous completed previously and @current this week.', { '@matched': nf(result.matched_pages), '@previous': nf(result.previous_completed), '@current': nf(result.current_completed) })}</p>`;
}

function comparisonMetricRows(engine, result) {
  if (result?.status !== 'comparable' || !result.metrics) return '';
  const label = engine === 'axe' ? 'axe-core' : 'Alfa';
  const metrics = [
    [engine === 'axe' ? t('Median axe violations / page') : t('Median Alfa failures / page'), result.metrics.median_findings],
    [engine === 'axe' ? t('Pages with axe violations') : t('Pages with Alfa failures'), result.metrics.pages_with_findings],
  ];
  return metrics.map(([name, metric]) => `<tr><td>${esc(label)}</td><th scope="row">${esc(name)}</th><td class="num">${nf(metric.previous)}</td><td class="num">${nf(metric.current)}</td><td>${delta(metric.delta)}</td></tr>`).join('');
}

function matchedChangeList(engineName, result) {
  if (result?.status !== 'comparable' || !result.rule_changes) {
    return `<h3>${esc(engineName)}</h3><p>${t('Not comparable: no matched-page rule trend is shown for this engine.')}</p>`;
  }
  const items = [];
  for (const id of result.rule_changes.appeared) {
    items.push(`<li><strong>${t('New:')}</strong> <code>${esc(id)}</code> ${t('appeared on a matched page.')}</li>`);
  }
  for (const id of result.rule_changes.resolved) {
    items.push(`<li><strong>${t('Resolved:')}</strong> <code>${esc(id)}</code> ${t('no longer fails on any matched page.')}</li>`);
  }
  for (const c of result.rule_changes.changed) {
    items.push(`<li><code>${esc(c.id)}</code> ${t('changed: @before → @after matched page(s) affected.', { '@before': nf(c.pagesBefore), '@after': nf(c.pagesAfter) })}</li>`);
  }
  if (items.length === 0) return `<h3>${esc(engineName)}</h3><p>${t('No rule-level changes on matched pages.')}</p>`;
  return `<h3>${esc(engineName)}</h3><ul>${items.join('\n')}</ul>`;
}

function comparabilitySection(summary, prev) {
  const comparison = summary.comparison;
  if (!comparison) {
    if (!prev) return '';
    return `<section class="comparison-summary" aria-labelledby="h-comparability">
${heading('h-comparability', t('Comparable accessibility change'), 2)}
<p class="note">${t('Not comparable: no matched-page comparison was recorded for this week. No accessibility trend is shown.')}</p>
</section>`;
  }
  const axe = comparison.engines?.axe;
  const alfa = comparison.engines?.alfa;
  const previousWeek = comparison.previous_week ?? prev?.week ?? '';
  const comparable = [axe, alfa].filter((result) => result?.status === 'comparable');
  const rows = `${comparisonMetricRows('axe', axe)}${comparisonMetricRows('alfa', alfa)}`;
  const changeCount = comparable.reduce((total, result) => {
    const changes = result.rule_changes;
    return total + (changes ? changes.appeared.length + changes.resolved.length + changes.changed.length : 0);
  }, 0);
  const changeDetails = previousWeek
    ? drilldown(
      'h-wow',
      t('Changes since @week', { '@week': previousWeek }),
      t('@n change(s)', { '@n': nf(changeCount) }),
      `${matchedChangeList('axe-core', axe)}${matchedChangeList('Alfa', alfa)}`
    )
    : '';
  return `<section class="comparison-summary" aria-labelledby="h-comparability">
${heading('h-comparability', t('Comparable accessibility change'), 2)}
<p class="meta">${t('Only URLs with a completed result from the same engine version in both weeks are compared. Matched pages are a subset, not a replacement for this week\'s whole-week counts.')}</p>
${comparisonEngineStatus('axe', axe)}
${comparisonEngineStatus('alfa', alfa)}
${rows ? `<table class="comparison-table">
<caption>${t('Matched-page accessibility results, @previous to @current.', { '@previous': esc(previousWeek), '@current': esc(summary.week) })}</caption>
<thead><tr><th scope="col">${t('Engine')}</th><th scope="col">${t('Metric')}</th><th scope="col" class="num">${esc(previousWeek)}</th><th scope="col" class="num">${esc(summary.week)}</th><th scope="col">${t('Change')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>` : ''}
${comparable.length === 0 ? `<p class="note">${t('No matched-page accessibility trend is shown for this week because the evidence is not comparable.')}</p>` : ''}
${changeDetails}
</section>`;
}

export function renderDomainReport(target, summary, prev, diff, series, bugs = [], csvLinks = { byRule: {}, bugsAll: null }, invSummary = null, progress = { new: [], fixed: [], regressed: [] }) {
  const score = scoreFor(summary);
  const scoreFormat = target.display?.score_format ?? 'percent';
  const traj = trajectory(series);
  const trendViol = series.map((s) => scoreFor(s)?.medianIssues ?? null);
  const csvLink = (href, text) => (href ? ` <a href="${esc(href)}" class="csv-link">${t(text)}</a>` : '');
  const prog = progress ?? { new: [], fixed: [], regressed: [] };
  const lanes = policyLaneCounts(bugs);
  // The single highest-leverage finding, surfaced as the one thing to do next.
  // A "biggest available win" must be an actionable WCAG requirement; best
  // practice/AAA findings belong in "Beyond the requirements", not the headline.
  const winPool = bugs.filter((bug) => bug.wcag_sc && isRequiredFinding(bug));
  const win = winPool.length ? rankBugs(winPool, 1)[0] : null;

  // --- Layer 3 detail, built once, then demoted into collapsed <details> ---
  const atGlanceInner = `<dl class="ledger">
  <div><dt>${t('Median axe violations / page')}</dt><dd>${fmtMedian(summary.axe.medianViolations)} ${sparkline(trendViol)}</dd></div>
  <div><dt>${t('Pages with axe violations')}</dt><dd>${t('@n of @total', { '@n': summary.axe.pagesWithViolations, '@total': summary.axe.pagesScanned ?? summary.pagesScanned })}${csvLink(csvLinks.axeAll, 'CSV')}</dd></div>
  <div><dt>${t('Median Alfa failures / page')}</dt><dd>${fmtMedian(summary.alfa.medianFailures)}</dd></div>
  <div><dt>${t('Pages with Alfa failures')}</dt><dd>${t('@n of @total', { '@n': summary.alfa.pagesWithFailures, '@total': summary.alfa.pagesScanned ?? summary.pagesScanned })}${csvLink(csvLinks.alfaAll, 'CSV')}</dd></div>
  <div><dt>${t('Unique pages audited')}</dt><dd>${summary.pagesAudited ?? summary.pagesScanned}</dd></div>
  ${summary.lighthouse ? `
  <div><dt>${t('Lighthouse performance (median)')}</dt><dd>${fmtScore(summary.lighthouse.medianPerformance)}<span class="bug-meta"> ${t('@n sampled', { '@n': summary.lighthouse.pagesSampled })}</span> ${csvLink(pageHref('lighthouse'), 'details')}</dd></div>
  <div><dt>${t('Lighthouse SEO (median)')}</dt><dd>${fmtScore(summary.lighthouse.medianSeo)}</dd></div>
  <div><dt>${t('Lighthouse best practices (median)')}</dt><dd>${fmtScore(summary.lighthouse.medianBestPractices)}</dd></div>
  ${summary.lighthouse.medianAgentic != null ? `<div><dt>${t('Lighthouse agentic (median)')}</dt><dd>${fmtScore(summary.lighthouse.medianAgentic)}</dd></div>` : ''}` : ''}
  ${summary.plainLanguage ? `
  <div><dt>${t('Words per page (median)')}</dt><dd>${summary.plainLanguage.medianWordsPerPage ?? t('n/a')}<span class="bug-meta"> ${t('main content, nav excluded')}</span></dd></div>
  ${summary.plainLanguage.medianReadingEase != null ? `<div><dt>${t('Reading ease (median)')}</dt><dd>${summary.plainLanguage.medianReadingEase}<span class="bug-meta"> ${t('@n prose pages', { '@n': summary.plainLanguage.pagesScored })}</span>${csvLink(summary.plainLanguage.readabilityCsv, 'details')}</dd></div>` : ''}
  ${summary.plainLanguage.medianGrade != null ? `<div><dt>${t('Reading grade (median)')}</dt><dd>${summary.plainLanguage.medianGrade}</dd></div>` : ''}
  ${summary.plainLanguage.topMisspellings?.length ? `<div><dt>${t('Misspellings')}</dt><dd>${t('@n+ distinct', { '@n': summary.plainLanguage.topMisspellings.length })}${csvLink(pageHref('readability', 'h-spelling'), 'details')}</dd></div>` : ''}` : ''}
  ${summary.linkCheck ? `
  <div><dt>${t('Broken links')}</dt><dd>${summary.linkCheck.brokenCount}${summary.linkCheck.brokenCount > 0 ? ` <a href="errors.html" class="csv-link">${t('details')}</a>` : ''}</dd></div>` : ''}
  ${summary.sustainability ? `
  <div><dt>${t('Median page weight')}</dt><dd>${kb(summary.sustainability.medianBytes)}
    ${diff?.sustainability ? delta(Math.round(diff.sustainability.medianBytesDelta / 1024), { unit: ' KB' }) : ''}<span class="bug-meta"> ${t('Legacy mixed byte basis (Content-Length or decoded body), not network transfer. CO₂/Wh are modelled estimates.')}</span></dd></div>
  <div><dt>${t('Median requests per page')}</dt><dd>${summary.sustainability.medianRequests}</dd></div>
  <div><dt>${sustainabilityHeadline(summary.sustainability).label}</dt><dd>${sustainabilityHeadline(summary.sustainability).value}</dd></div>` : ''}
</dl>
${prev && summary.pagesScanned !== prev.pagesScanned ? `<p class="note">${t('Note: page counts differ between weeks (@prev → @cur). Prefer the "pages affected" columns over raw instance counts when comparing.', { '@prev': prev.pagesScanned, '@cur': summary.pagesScanned })}</p>` : ''}
${coverageTable(summary)}`;

  const body = `
<h1>${esc(target.domain)}: ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav('overview')}
${accessBanner(summary.access, target.user_agent)}
<p class="meta">${t('This is the <strong>@week</strong> ISO-week report (<strong>@fetched</strong> pages fetched, <strong>@audited</strong> unique pages audited by axe/Alfa). Generated @date.', { '@week': esc(summary.week), '@fetched': summary.pagesScanned, '@audited': summary.pagesAudited ?? summary.pagesScanned, '@date': esc(summary.generatedAt.slice(0, 10)) })}
${prev ? t('Compared against @week (@n fetched).', { '@week': esc(prev.week), '@n': prev.pagesScanned }) : t('First recorded week; no comparison yet.')} ${t('The dashboard headline uses a rolling last-7-days window; this page is the full ISO week.')}
${t('Machine-readable API:')} <a href="../../../api/v1/${esc(target.key)}/snapshot.json">snapshot.json</a> · <a href="../../../api/v1/${esc(target.key)}/${esc(summary.week)}/findings.json">findings.json</a>.</p>

${score && scoreFormat !== 'none' ? `<aside class="scorecard" aria-label="Automated accessibility health (axe) scorecard">
  <span class="score-label">${t('Automated accessibility health (axe)')}</span>
  ${scoreFormat !== 'percent' ? `<span class="grade grade-${esc(score.grade)}">${esc(score.grade)}</span>` : ''}
  ${scoreFormat !== 'letter' ? `<span class="score">${score.score}<span class="score-max">/100</span></span>` : ''}
  <span class="score-detail">${t('The typical axe-tested page has @n axe violation(s).', { '@n': score.medianIssues })}
  ${t('@n of @total axe-tested pages had violations.', { '@n': nf(summary.axe.pagesWithViolations), '@total': nf(summary.axe.pagesScanned) })}
  ${traj ? `${t('Matched-page axe score:')} <strong class="traj traj-${esc(traj.direction)}">${esc(t(traj.direction))}</strong> ${t('(@delta pts since @week; @n matched pages).', { '@delta': (traj.delta >= 0 ? '+' : '') + traj.delta, '@week': esc(traj.fromWeek), '@n': nf(traj.matchedPages) })}` : ''}</span>
  <span class="score-caveat">${t('Automated indicator, not a WCAG conformance score. 0–100; higher is better. It maps the median violation count on axe-tested pages to a benchmark curve; Alfa is reported separately. Manual testing is incomplete, so a high value is not proof of conformance.')}</span>
  ${(() => {
    const cov = summarizeCoverage(summary, prev, invSummary);
    if (!cov) return '';
    const axe = cov.engines.find((entry) => entry.engine === 'axe');
    const alfa = cov.engines.find((entry) => entry.engine === 'alfa');
    return `<span class="score-coverage">${t('Coverage for this metric: @audited audited page(s) of @fetched fetched. Axe ran on @axe@alpha. Do not compare scores when coverage changes substantially.', {
      '@audited': nf(cov.pages_audited ?? 0),
      '@fetched': nf(cov.pages_scanned ?? 0),
      '@axe': axe ? `${axe.pages}${axe.share != null ? ` (${axe.share}%)` : ''}` : t('not recorded'),
      '@alpha': alfa ? `; Alfa on ${alfa.pages}${alfa.share != null ? ` (${alfa.share}%)` : ''}` : '',
    })}</span>`;
  })()}
</aside>
<p class="note score-scope-note" id="score-scope-note" hidden>${t('You have URL exclusions active. They filter the findings on the Accessibility page; the score still reflects all axe-tested pages in the sample.')}</p>` : scoreFormat !== 'none' ? `<p class="note">${t('Automated accessibility health (axe): unavailable because completed axe evidence is missing or incomplete.')}</p>` : ''}

${coverageSummarySection(summary, prev, invSummary)}
${comparabilitySection(summary, prev)}
${performanceResourcesSection(summary)}
${performanceInvestigationsSection(summary)}

<p class="meta">${t('Primary standards queue: @n required finding type(s) (handling: report). Verification queue: @r required finding type(s) (handling: review). Aspirational queue: @asp finding type(s). Advisory queue: @a finding type(s). Unmapped review queue: @u finding type(s).', {
  '@n': lanes.requiredReport,
  '@r': lanes.requiredReview,
  '@asp': lanes.aspirationalReport,
  '@a': lanes.advisoryReport,
  '@u': lanes.unmappedReview,
})}</p>

<section aria-labelledby="h-deltas">
<h2 id="h-deltas" class="visually-hidden">${t('Change this week')}</h2>
<dl class="ledger deltas">
  ${(() => {
    const ds = prog.deltaSeries ?? [];
    const col = (k) => ds.map((d) => d[k] ?? 0);
    return `${statTile('New this week', nf(prog.new.length), { spark: col('new') })}
  ${statTile('Fixed this week', nf(prog.fixed.length), { spark: col('fixed'), tone: prog.fixed.length ? 'better' : null })}
  ${statTile('Regressed this week', nf(prog.regressed.length), { spark: col('regressed'), tone: prog.regressed.length ? 'worse' : null })}`;
  })()}
</dl>
</section>

${scopeSummaryLine(summary, pageHref('accessibility', 'h-scope'))}

${win ? `<aside class="callout callout-win" aria-labelledby="h-win">
<h2 id="h-win">${t('Biggest available win')}</h2>
<p><a href="${esc(pageHref('accessibility', win.instance_id))}"><strong>${esc(win.summary)}</strong></a> — ${requirementCell(win)} · <span class="sev-badge">${esc(t(win.severity))}</span> ${t('across @n page(s)', { '@n': win.frequency.pages_affected })}.${win.remediation_tip ? ` ${esc(win.remediation_tip)}` : (win.suggested_fix ? ` ${esc(win.suggested_fix)}` : '')}</p>
</aside>` : ''}

${invSummary ? `<p class="meta">${t('Over the whole history of this site, <strong>@known</strong> unique pages have been scanned at least once; <strong>@withIssues</strong> have known accessibility issues. <strong>@thisWeek</strong> of them were re-checked this ISO week.', { '@known': invSummary.totalKnownPages, '@withIssues': invSummary.pagesWithKnownIssues, '@thisWeek': invSummary.scannedThisWeek })} <a href="../../../data/${esc(target.key)}/domain.json">${t('Download full data (JSON)')}</a>.</p>` : ''}

${exclusionBox(target)}
<div id="exclude-banner" class="exclusion-banner" role="status" hidden></div>

${fixFirstSection(bugs, target.findingPolicy?.conformance)}

${progressSection(prog, bugs)}

${drilldown('h-summary', t('This week at a glance'), t('@n issue type(s)', { '@n': nf(bugs.length) }), atGlanceInner)}

${series.length > 1 ? `<p class="meta see-history"><a href="${esc(pageHref('history'))}"><strong>${esc(t('History & Trends'))} →</strong></a> ${t('Severity, Lighthouse and other measures across @n weeks.', { '@n': nf(series.length) })}</p>` : ''}

${resourcesSection(summary)}
${exclusionFilterScript()}
`;
  return layout({
    title: `${target.domain} ${summary.week} | vital-scans`,
    page: "index",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li aria-current="page">${esc(target.domain)} ${esc(summary.week)}</li>`,
    body,
    depth: 3,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

function policyLaneCounts(bugs) {
  const out = {
    requiredReport: 0,
    requiredReview: 0,
    aspirationalReport: 0,
    advisoryReport: 0,
    unmappedReview: 0,
  };
  for (const b of bugs ?? []) {
    if (b.obligation === 'required' && b.handling === 'report') out.requiredReport++;
    else if (b.obligation === 'required' && b.handling === 'review') out.requiredReview++;
    else if (b.obligation === 'aspirational' && b.handling === 'report') out.aspirationalReport++;
    else if (b.obligation === 'advisory' && b.handling === 'report') out.advisoryReport++;
    else if (b.obligation === 'unmapped' && b.handling === 'review') out.unmappedReview++;
  }
  return out;
}

function renderTrainingPriorities(priorities, advice) {
  if (!priorities || priorities.length === 0) return '';
  const rows = priorities.map((p) => {
    const inconsistencyCell = p.component_inconsistency
      ? '<span class="tp-inconsistency" title="3+ distinct rules on this SC, each on ≥5 pages — may indicate inconsistent component implementations">Component inconsistency</span>'
      : '';
    return `<tr>
<td><strong>${esc(p.wcag_sc)}</strong></td>
<td>${esc(p.label)}</td>
<td class="num">${p.total_pages}</td>
<td class="num">${p.rule_count}</td>
<td>${inconsistencyCell}${p.shared_component_rule_count ? `<div class="meta">${t('@n of @total rule(s) are verified shared-component findings.', { '@n': p.shared_component_rule_count, '@total': p.rule_count })}</div>` : ''}</td>
</tr>`;
  }).join('\n');
  const adviceHtml = advice
    ? `<div class="tp-advice"><strong>Training recommendation:</strong> ${esc(advice)}</div>`
    : '';
  return `<section class="training-priorities" aria-labelledby="h-training">
<h2 id="h-training">Training priorities</h2>
<p class="meta">Top WCAG success criteria by pages affected this week. Use these to focus team training on the highest-impact issues.</p>
${adviceHtml}
<table class="tp-table">
<thead><tr><th>SC</th><th>Criterion</th><th class="num">Pages</th><th class="num">Rules</th><th>Notes</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</section>`;
}

/**
 * Standalone accessibility page: bug reports (with anchored <details> per bug),
 * axe-core and Alfa rule tables, and the consensus deduplication summary.
 * Linked from the overview and from "Fix these first" deep links.
 *
 * excludePatterns: optional array of URL substrings to exclude from the report
 * (from config or query params). Filters bug counts and affected pages.
 */
export function renderAccessibilityPage(target, summary, bugs, csvLinks, reporting = {}, excludePatterns = []) {
  const { trainingPriorities = [], trainingAdvice = null } = reporting;
  const evaluationNotes = [];
  if (reporting.acrYaml) {
    evaluationNotes.push(`<p class="meta"><strong>Draft automated accessibility evidence (OpenACR format) — not a conformance report.</strong> <a href="${esc(reporting.acrYaml)}">Download OpenACR-formatted data (draft)</a>. This is data for OpenACR tooling, not a completed ACR: machine-readable, but manual AT testing is incomplete and many criteria remain unknown.</p>`);
  }
  if (reporting.wcagEm) {
    evaluationNotes.push(`<p class="meta"><strong>Draft automated WCAG-EM-aligned evaluation — not a conformance claim.</strong> <a href="${esc(reporting.wcagEm)}">Download WCAG-EM report</a>. It describes the weekly sample and records each criterion as failure or not evaluated. The sample is not a WCAG-EM representative sample, and manual evaluation is incomplete.</p>`);
  }
  if (reporting.earlExport?.jsonld) {
    const earl = reporting.earlExport;
    const count = Number.isFinite(Number(earl.assertionCount))
      ? `${nf(Number(earl.assertionCount))} explicit observation assertion(s)`
      : 'explicit observation assertions';
    const status = earl.status ? ` Coverage status: ${esc(String(earl.status))}.` : '';
    evaluationNotes.push(`<p class="meta"><strong>EARL 1.0 JSON-LD evidence export — not a conformance claim.</strong> <a href="${esc(earl.jsonld)}" download>Download EARL 1.0 JSON-LD</a> and <a href="${esc(earl.coverage)}" download>Download the coverage manifest</a>. ${esc(count)} from the stored page records.${status} The manifest explains sampling, caps and unavailable evidence; an absent result is not a pass.</p>`);
  }
  if (reporting.earlExport?.failed) {
    evaluationNotes.push(`<p class="meta"><strong>EARL export failed for this week.</strong> The normal report is unaffected and no download link is shown.</p>`);
  }
  const acrNote = evaluationNotes.join('\n');
  const body = `
<h1>${esc(target.domain)}: ${t('Accessibility')} — ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav('accessibility')}
${accessBanner(summary.access, target.user_agent)}
${summary.alfa?.skippedPages ? `<p class="note">${t('Alfa skipped @n page(s) that were too large to audit safely. This is an engine limitation, not a clean result; axe results and the evidence coverage still apply.', { '@n': nf(summary.alfa.skippedPages) })}</p>` : ''}
${acrNote}
${scopeSummaryLine(summary, '#h-scope')}
${evidenceCoverageSection(summary)}
${liveInspectHelp()}
${renderTrainingPriorities(trainingPriorities, trainingAdvice)}
${nextActionsSection(summary, bugs, reporting)}
${bugReportsSection(target, summary, bugs, csvLinks.bugsAll ?? null, reporting, excludePatterns)}
<section aria-labelledby="h-axe">
${heading('h-axe', t('Deque axe-core findings'))}
<details class="engine-findings">
<summary>Rule-level axe-core summary (${Object.keys(summary.axe.rules).length} rule type(s))</summary>
<p class="meta">Each failing rule links out to the axe-core documentation. For full element-level detail including HTML snippets and XPaths, see the bug reports above.</p>
${ruleTable(`axe-core rules failing in ${summary.week}, by pages affected`, summary.axe.rules, 'axe-core', 'axe-core', csvLinks)}
</details>
</section>
<section aria-labelledby="h-alfa">
${heading('h-alfa', t('Siteimprove Alfa findings'))}
<details class="engine-findings">
<summary>Rule-level Alfa summary (${Object.keys(summary.alfa.rules).length} rule type(s))</summary>
<p class="meta">Rule-level summary from Siteimprove Alfa (W3C ACT-based). Findings that overlap with axe-core on the same WCAG success criterion are noted as possible duplicates in the bug reports above.</p>
${ruleTable(`Alfa rules failing in ${summary.week}, by pages affected`, summary.alfa.rules, 'Alfa', 'alfa', csvLinks)}
</details>
</section>
${consensusSection(summary, bugs)}
`;
  return layout({
    title: `${target.domain} Accessibility ${summary.week} | vital-scans`,
    page: "accessibility",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">Accessibility</li>`,
    body,
    extraScript: inspectCopyScript(),
    depth: 3,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * Standalone standards & security page.
 */
export function renderStandardsPage(target, summary) {
  const content = standardsSection(summary);
  if (!content) {
    return emptyCriterionPage(target, summary, { active: 'standards', label: 'Web standards & metadata', message: 'No web-standards checks ran on this week\'s sampled pages.' });
  }
  const body = `
<h1>${esc(target.domain)}: ${t('Web standards & metadata')} — ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav('standards')}
${content}
`;
  return layout({
    title: `${target.domain} Standards ${summary.week} | vital-scans`,
    page: "standards",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t("Standards")}</li>`,
    body,
    depth: 3,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

export function renderSecurityPage(target, summary) {
  const content = securitySection(summary);
  if (!content) {
    return emptyCriterionPage(target, summary, { active: 'security', label: 'Security & public interest', message: 'No security or public-interest checks ran on this week\'s sampled pages.' });
  }
  const body = `
<h1>${esc(target.domain)}: ${t('Security & public interest')} — ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav('security')}
${content}
`;
  return layout({
    title: `${target.domain} Security ${summary.week} | vital-scans`,
    page: "security",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t("Security")}</li>`,
    body,
    depth: 3,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * Standalone errors page: broken links and non-404 error pages.
 */
export function renderErrorsPage(target, summary, csvHref = null) {
  const content = linksAndErrorsSection(summary, csvHref);
  if (!content) {
    return emptyCriterionPage(target, summary, { active: 'errors', label: 'Broken Links & Errors', message: 'No broken links or error pages were found on this week\'s sampled pages — clean week.' });
  }
  const body = `
<h1>${esc(target.domain)}: ${t('Broken Links & Errors')} — ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav('errors')}
${content}
`;
  return layout({
    title: `${target.domain} Errors ${summary.week} | vital-scans`,
    page: "errors",
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">Errors</li>`,
    body,
    depth: 3,
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}

/**
 * Fleet-wide sustainability trend: fleet mean CO₂g (or Wh) per page across
 * all active domains by week, expressed as a simple week-over-week line chart.
 * Only weeks where ≥1 domain has sustainability data contribute.
 */
function fleetSustainabilityChart(ranked) {
  const withData = ranked.filter((d) => d.series.some((s) => s.sustainability));
  if (withData.length === 0) return '';
  const allWeeks = [...new Set(withData.flatMap((d) => d.series.map((s) => s.week)))].sort();
  if (allWeeks.length < 2) return '';

  // Per week: fleet mean of each domain's mean CO₂g/page (equal-weight per domain).
  const useEnergy = SUSTAINABILITY_METRIC === 'energy';
  const pts = allWeeks.map((week) => {
    const vals = withData
      .map((d) => {
        const s = d.series.find((x) => x.week === week);
        return useEnergy ? (s?.sustainability?.meanEnergyWh ?? null) : (s?.sustainability?.meanCo2g ?? null);
      })
      .filter((v) => v != null);
    return { week, value: vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 1000) / 1000 : null };
  }).filter((p) => p.value != null);
  if (pts.length < 2) return '';

  const label = useEnergy ? 'Fleet mean energy per page (Wh)' : 'Fleet mean CO₂ per page (g)';
  const unit = useEnergy ? ' Wh' : ' g';
  return lineChart(label, pts, { unit, lowerIsBetter: true });
}

/**
 * Overlay line chart: every domain's median axe violations/page over the
 * weeks they share. Progressive enhancement: the SVG + table below are the
 * no-JS baseline (dash-distinguished, not color alone); the data-parachart
 * manifest lets the loader mount an accessible <para-chart> with a distinct
 * color per domain and an interactive legend (hover/focus highlights the
 * matching line) — see PARACHART_LOADER. If JS is off or the runtime fails
 * to load, the SVG + table remain and nothing regresses.
 */
function crossDomainChart(ranked) {
  const withSeries = ranked.filter((d) => d.series.length > 1);
  if (withSeries.length < 1) return '';
  const allWeeks = [...new Set(withSeries.flatMap((d) => d.series.map((s) => s.week)))].sort();
  if (allWeeks.length < 2) return '';
  const W = 720, H = 240, padL = 40, padR = 140, padT = 16, padB = 28;
  const valAt = (d, week) => {
    const s = d.series.find((x) => x.week === week);
    return s ? (s.axe.medianViolations ?? null) : null;
  };
  const allVals = withSeries.flatMap((d) => allWeeks.map((w) => valAt(d, w))).filter((v) => v != null);
  if (allVals.length === 0) return '';
  const max = Math.max(...allVals, 1);
  const x = (i) => padL + (i / (allWeeks.length - 1)) * (W - padL - padR);
  const y = (v) => H - padB - (v / max) * (H - padT - padB);
  const dashes = ['', '6 3', '2 3', '8 3 2 3', '4 2'];

  const lines = withSeries.map((d, di) => {
    const pts = allWeeks
      .map((w, i) => ({ i, v: valAt(d, w) }))
      .filter((p) => p.v != null)
      .map((p) => `${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`)
      .join(' ');
    const ly = padT + 14 + di * 16;
    return {
      line: `<polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="${dashes[di % dashes.length]}" opacity="0.85"/>`,
      legend: `<g transform="translate(${W - padR + 6},${ly})"><line x1="0" y1="-4" x2="18" y2="-4" stroke="currentColor" stroke-width="2" stroke-dasharray="${dashes[di % dashes.length]}"/><text x="22" y="0" class="axis">${esc(d.target.domain)}</text></g>`,
    };
  });
  const xlabels = [0, Math.floor((allWeeks.length - 1) / 2), allWeeks.length - 1]
    .filter((v, idx, a) => a.indexOf(v) === idx)
    .map((i) => `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" class="axis">${esc(allWeeks[i].slice(5))}</text>`)
    .join('');

  const table = `<table class="visually-hidden"><caption>Median axe violations per page by domain and week</caption>
<thead><tr><th scope="col">Domain</th>${allWeeks.map((w) => `<th scope="col">${esc(w)}</th>`).join('')}</tr></thead>
<tbody>${withSeries.map((d) => `<tr><th scope="row">${esc(d.target.domain)}</th>${allWeeks.map((w) => `<td>${valAt(d, w) ?? '—'}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

  const manifest = buildMultiLineManifest(
    'Median axe violations per page',
    'Median axe violations',
    withSeries.map((d) => ({
      key: d.target.domain,
      points: allWeeks.map((w) => ({ week: w, value: valAt(d, w) })),
    }))
  );

  return `<figure class="chart"${parachartAttr(manifest)}>
<figcaption>Median axe violations per page, all domains — lower is better</figcaption>
<svg viewBox="0 0 ${W} ${H}" class="linechart chart-fallback" role="img" aria-label="Median axe violations per page over time, compared across ${withSeries.length} domains" preserveAspectRatio="xMidYMid meet">
  ${lines.map((l) => l.line).join('')}${lines.map((l) => l.legend).join('')}${xlabels}
  <text x="4" y="${(y(max) + 4).toFixed(1)}" class="axis">${max}</text><text x="4" y="${(y(0) + 4).toFixed(1)}" class="axis">0</text>
</svg>
${table}
</figure>`;
}

const wafAllowlistUrl = () => `${repoBlobBase()}/WAF-ALLOWLIST.md`;

function statusList(statuses) {
  return Object.entries(statuses ?? {}).sort((a, b) => b[1] - a[1]).map(([s, n]) => `HTTP ${s} × ${n}`).join(', ');
}

/**
 * Why a site blocks the scanner, as list items, plus what to ask the site
 * for. Every cause is a text label, never colour alone.
 */
export function accessReasons(access, userAgent = 'vital-scans') {
  const items = [];
  const actions = [];
  const labels = [];
  const ua = esc(String(userAgent).split('/')[0] || 'vital-scans');
  const fw = access?.firewall;
  if (fw?.pages) {
    const by = fw.by?.length ? ` ${t('Identified as @firewalls.', { '@firewalls': esc(fw.by.join(', ')) })}` : '';
    labels.push(t('blocked by a firewall'));
    items.push(`<strong>${t('Blocked by a firewall')}</strong>: ${t('@count page(s) got a challenge or refusal instead of the page (@statuses).', { '@count': fw.pages, '@statuses': esc(statusList(fw.statuses)) })}${by}`);
    actions.push(t('Ask the site’s web team to let the user agent <code>@ua</code> through its firewall (<a href="@href">what to send them</a>).', { '@ua': ua, '@href': wafAllowlistUrl() }));
  }
  const rb = access?.robots;
  if (rb?.rootBlocked || rb?.skipped) {
    labels.push(t('blocked by robots.txt'));
    items.push(`<strong>${t('Blocked by robots.txt')}</strong>: ${rb.rootBlocked
      ? t('robots.txt disallows the scanner for the whole site.')
      : t('@count page(s) skipped because robots.txt disallows them for the scanner.', { '@count': rb.skipped })}`);
    actions.push(t('Ask the site to allow <code>@ua</code> in its robots.txt.', { '@ua': ua }));
  }
  if (access?.connection) {
    labels.push(t('unreachable'));
    items.push(`<strong>${t('Unreachable')}</strong>: ${t('no page loaded in @runs run(s)', { '@runs': access.connection.runs })}${access.connection.error ? ` (${esc(access.connection.error.replace(/\.$/, ''))})` : ''}.`);
    actions.push(t('Run Actions → diagnose for this domain to see what the scanner’s network gets. A network block has to be lifted by the site’s team.'));
  }
  if (access?.cooldown?.next_probe_week) {
    labels.push(t('in cooldown'));
    items.push(`<strong>${t('Scanning is paused')}</strong>: ${t('the scanner stopped after repeated blocking. Next probe week: @week; routine scans will not request this site before then.', { '@week': access.cooldown.next_probe_week })}`);
  }
  if (access?.level === 'blocked' && Object.keys(access.errorStatuses ?? {}).length) {
    items.push(t('Other pages answered with an error: @statuses.', { '@statuses': esc(statusList(access.errorStatuses)) }));
  }
  return { items, actions, labels };
}

/**
 * Dashboard alert for every configured site the scanner couldn't fully
 * scan: blocked, partly blocked or unreachable first, then sites with no
 * scan data yet. Placed above the ranking, not collapsed, because a missing
 * or partial result is the first thing a reader needs to know.
 */
export function accessAlert(entries) {
  const stopped = entries.filter((e) => ['blocked', 'partial'].includes(e.access?.level));
  const waiting = entries.filter((e) => e.access?.level === 'not-scanned');
  if (!stopped.length && !waiting.length) return '';
  const label = (level) => (level === 'partial' ? t('Partly blocked') : t('Blocked'));
  const names = (list) => {
    const shown = list.slice(0, 3).map((e) => esc(e.domain)).join(', ');
    return list.length > 3 ? `${shown} ${t('and @count more', { '@count': list.length - 3 })}` : shown;
  };
  const list = stopped.map((e) => {
    const { items, actions } = accessReasons(e.access, e.userAgent);
    const name = e.href ? `<a href="${esc(e.href)}">${esc(e.domain)}</a>` : esc(e.domain);
    return `<li><strong>${name}</strong>: ${label(e.access.level)}.
<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>
${actions.length ? `<p>${actions.join(' ')}</p>` : ''}</li>`;
  }).join('\n');
  const notYet = waiting.length
    ? `<p>${t('Not scanned yet: @domains. No scan has saved any data for them.', { '@domains': waiting.map((e) => esc(e.domain)).join(', ') })}</p>`
    : '';
  const summary = stopped.length
    ? t('Sites blocking the scanner (@count): @domains', { '@count': stopped.length, '@domains': names(stopped) })
    : t('Sites not scanned yet (@count): @domains', { '@count': waiting.length, '@domains': names(waiting) });
  // The summary names the count and the sites, so the notice reads at a
  // glance while closed. No heading inside <summary>: its button role hides
  // headings from some screen readers, so the region is labelled instead.
  return `<section class="access-notice" aria-labelledby="h-access">
<details>
<summary><span id="h-access">${summary}</span></summary>
${stopped.length ? `<p>${t('A firewall rule, a robots.txt rule or a network block stopped the scanner on these sites, so their results are missing or partial. The fix is on the site’s side.')}</p>
<ul>${list}</ul>` : ''}
${notYet}
</details>
</section>`;
}

/**
 * Notice at the top of a domain's pages when the scanner was blocked. Open
 * when nothing could be audited, since it is then the page's whole story;
 * closed when only part of the site was blocked.
 */
export function accessBanner(access, userAgent) {
  if (!['blocked', 'partial'].includes(access?.level)) return '';
  const { items, actions, labels } = accessReasons(access, userAgent);
  const title = access.level === 'partial'
    ? t('Part of this site blocks the scanner')
    : t('This site blocks the scanner');
  const scope = access.level === 'partial'
    ? t('The results below cover only the pages the scanner could reach.')
    : t('No page could be audited, so there are no accessibility results for this site.');
  return `<section class="access-notice" aria-labelledby="h-access-banner">
<details${access.level === 'blocked' ? ' open' : ''}>
<summary><span id="h-access-banner">${title}${labels.length ? `: ${labels.join(', ')}` : ''}</span></summary>
<p>${scope}</p>
<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>
${actions.length ? `<p>${actions.join(' ')}</p>` : ''}
</details>
</section>`;
}

export function renderIndex(dashboard, { branding = {}, unscanned = [] } = {}) {
  // Profile branding overrides the default headline/intro; absent (the
  // GitHub Pages default) it falls back to the original copy unchanged.
  const h1 = branding.title || t('Weekly quality ledger');
  const intro = branding.intro
    || t('Accessibility and sustainability, measured continuously with open source tools. We scan thousands of pages per site over each week, with pauses so we do not overload the site.');
  const pageTitle = branding.title ? `${branding.title} | vital-scans` : 'vital-scans | weekly quality ledger';
  // A target whose latest week audited nothing (a firewall, robots.txt or
  // network block) is listed in the access alert instead of the ranking, so
  // it can't read as a zero-violation success.
  const isBlocked = (latest) => latest.access?.level === 'blocked' || (!latest.access && latest.blocked);
  const blocked = dashboard.filter(({ series }) => isBlocked(series[series.length - 1]));
  const active = dashboard.filter(({ series }) => !isBlocked(series[series.length - 1]));
  const reportHref = (target, latest) => `reports/${target.key}/${latest.week}/index.html`;
  // A pruned week's committed summary may predate `access`; its `blocked`
  // status still says whether a firewall refused the scanner.
  const legacyAccess = (latest) => {
    const n = latest.pagesScanned ?? 1;
    const statuses = { [latest.blocked.status]: n };
    return [401, 403, 429].includes(latest.blocked.status)
      ? { level: 'blocked', firewall: { pages: n, statuses, by: [] }, errorStatuses: {} }
      : { level: 'blocked', firewall: { pages: 0 }, errorStatuses: statuses };
  };
  const accessSection = accessAlert([
    ...dashboard.map(({ target, series }) => {
      const latest = series[series.length - 1];
      return { domain: target.domain, href: reportHref(target, latest), userAgent: target.user_agent, access: latest.access ?? (latest.blocked ? legacyAccess(latest) : null) };
    }),
    ...unscanned.map(({ target, access }) => ({ domain: target.domain, userAgent: target.user_agent, access })),
  ]);

  // Rank snapshot scores from the trailing-7-day window; matched-page change
  // is a separate comparison between the latest two stored ISO weeks.
  const medAxe = (s) => scoreFor(s)?.medianIssues ?? null;
  const ranked = active
    .map((d) => {
      const win = d.windowSummary ?? d.series[d.series.length - 1];
      return { ...d, latest: d.series[d.series.length - 1], win, score: scoreFor(win), traj: trajectory(d.series) };
    })
    .sort((a, b) => (b.score?.score ?? -1) - (a.score?.score ?? -1));

  const arrow = (tr) => {
    if (!tr) return esc(t('Not comparable'));
    const sym = tr.direction === 'improving' ? '▲' : tr.direction === 'worsening' ? '▼' : '▬';
    return `<span class="traj traj-${esc(tr.direction)}">${sym} ${esc(t(tr.direction))} ${tr.delta >= 0 ? '+' : ''}${tr.delta}</span> <span class="bug-meta">${t('Compared with @week (@n matched pages)', { '@week': esc(tr.fromWeek), '@n': nf(tr.matchedPages) })}</span>`;
  };
  const rows = ranked
    .map((d) => {
      const { target, series, latest, win, score, traj } = d;
      const trend = series.map(medAxe);
      const partly = latest.access?.level === 'partial' ? ` <strong class="access-flag">${t('Partly blocked')}</strong>` : '';
      return `<tr>
  <th scope="row"><a href="reports/${esc(target.key)}/${esc(latest.week)}/index.html">${esc(target.domain)}</a>${partly}</th>
  <td class="num">${fmtA11yGrade(score, target.display?.score_format ?? 'percent')}</td>
  <td>${arrow(traj)}</td>
  <td class="num">${win.pagesAudited ?? win.pagesScanned}</td>
  <td class="num">${fmtMedian(win.axe.medianViolations)}</td>
  <td class="num">${fmtMedian(win.alfa.medianFailures)}</td>
  <td>${sparkline(trend)}<span class="visually-hidden">Median axe violations per page over ${series.length} weeks: ${trend.map((value) => value ?? 'n/a').join(', ')}.</span></td>
</tr>`;
    })
    .join('\n');

  // Overlay chart: every domain's median axe violations/page over time.
  const overlay = crossDomainChart(ranked);
  // Fleet sustainability trend: mean CO₂g/page across all domains by week.
  const sustainTrend = ''; // fleet sustainability trend removed — too early to tell a useful story

  // Fleet-wide worst offenders: highest-impact issues across all domains.
  const worst = fleetWorstOffenders(active.map((d) => ({ target: d.target, bugs: d.bugs ?? [] })), 20);
  const worstSection = worst.length === 0 ? '' : `
<section aria-labelledby="h-worst">
${heading('h-worst', t('Highest-impact issues across all sites'))}
<p class="meta">${t('Highest-impact issues fleet-wide: legally required findings first, then the rest of each site\'s conformance target, then AAA and best-practice findings. Within each, ranked by pages affected × severity × people reached.')}</p>
<table>
<caption>${t('Top @n issues across all active sites.', { '@n': worst.length })}</caption>
<thead><tr><th scope="col">${t('Domain')}</th><th scope="col">${t('Issue')}</th><th scope="col">${t('Requirement')}</th><th scope="col">${t('Severity')}</th><th scope="col" class="num">${t('Pages')}</th></tr></thead>
<tbody>${worst
    .map((b) => `<tr>
  <th scope="row"><a href="reports/${esc(b.key)}/${esc(b._week)}/index.html">${esc(b.domain)}</a></th>
  <td>${esc(b.summary)}</td>
  <td>${requirementCell(b)}</td>
  <td><span class="sev-badge">${esc(t(b.severity))}</span></td>
  <td class="num">${b.frequency.pages_affected}</td>
</tr>`)
    .join('\n')}</tbody>
</table>
</section>`;

  // Fleet-wide tech ↔ issue associations: merge every active domain's latest
  // tech↔finding model, then rank pairs by lift × sites-affected. A finding
  // that recurs with the same technology across multiple independent sites is
  // the strongest systemic signal — likely a bug in that technology itself.
  const tfEntries = active
    .map((d) => {
      const latest = d.series[d.series.length - 1];
      return latest.techFindings?.model ? { domain: d.target.domain, model: latest.techFindings.model } : null;
    })
    .filter(Boolean);
  let techFindingsSection = '';
  if (tfEntries.length >= 2) {
    const fleet = mergeFleet(tfEntries);
    const fleetPairs = rankFleetAssociations(fleet, { minPages: 5, minSites: 2, limit: 25 });
    if (fleetPairs.length) {
      techFindingsSection = `
<section aria-labelledby="h-techfindings">
${heading('h-techfindings', t('Cross-technology issues'))}
<p class="meta">${t('Accessibility findings at least 1.5 times as common on pages running a technology as on pages without it, on two or more sites — a sign that a barrier lives in a shared CMS, theme, or widget rather than in one site\'s content. Ranked by sites affected, then by how much more common. Association, not proof of cause: confirm before attributing. A technology on nearly every page has nothing to compare against, so it is not listed.')}</p>
<table class="sortable">
<caption>${t('Top @n technology ↔ finding associations spanning ≥2 sites.', { '@n': fleetPairs.length })}</caption>
<thead><tr>
  <th scope="col">${t('Technology')}</th>
  <th scope="col">${t('Finding')}</th>
  <th scope="col" class="num">${t('Times as common (95% CI)')}</th>
  <th scope="col" class="num">${t('Sites')}</th>
  <th scope="col" class="num">${t('Pages')}</th>
</tr></thead>
<tbody>${fleetPairs
        .map((p) => `<tr>
  <th scope="row">${esc(p.tech)}</th>
  <td>${esc(findingLabel(p.finding))}</td>
  <td class="num" data-sort="${p.ratio ?? 1e9}">${p.ratio == null ? t('only with it') : p.ci_low == null ? `${p.ratio.toFixed(1)}×` : t('@ratio× (95% CI @low–@high)', { '@ratio': p.ratio.toFixed(1), '@low': p.ci_low.toFixed(1), '@high': p.ci_high.toFixed(1) })}</td>
  <td class="num">${p.sites}</td>
  <td class="num">${p.pairPages}</td>
</tr>`)
        .join('\n')}</tbody>
</table>
</section>`;
    }
  }

  // Fleet-wide Lighthouse recommendations: merge each domain's latest
  // non-accessibility recommendations by audit id, tracking how many sites and
  // how many pages each affects, plus total estimated savings. A recommendation
  // common across many independent government sites is a shared platform/CDN
  // problem worth a coordinated fix.
  const lhMerged = {}; // auditId -> { id, category, title, sites, pages, savingsBytes, savingsMs }
  for (const d of active) {
    const recos = d.series[d.series.length - 1]?.lighthouse?.recommendations ?? [];
    for (const r of recos) {
      if (LH_METRIC_AUDITS.has(r.id)) continue;
      const e = (lhMerged[r.id] ??= { id: r.id, category: r.category, title: r.title, sites: 0, pages: 0, savingsBytes: 0, savingsMs: 0 });
      e.sites++;
      e.pages += r.pages ?? 0;
      e.savingsBytes += r.savingsBytes ?? 0;
      e.savingsMs += r.savingsMs ?? 0;
    }
  }
  const lhFleet = Object.values(lhMerged)
    .filter((e) => e.sites >= 2) // only issues common to multiple sites
    .sort((a, b) => b.sites - a.sites || b.pages - a.pages)
    .slice(0, 25);
  let lighthouseFleetSection = '';
  if (lhFleet.length) {
    const catLabel = (c) => t(LH_CATEGORY_LABELS[c] ?? c);
    lighthouseFleetSection = `
<section aria-labelledby="h-lhfleet">
${heading('h-lhfleet', t('Common Lighthouse recommendations'))}
<p class="meta">${t('Non-accessibility issues Google Lighthouse flagged on multiple sites\' sampled pages — performance, best-practices, SEO, and AI-readiness. Recurring across independent government sites usually points at a shared platform, theme, or CDN, where one coordinated fix helps everyone. Ranked by number of sites affected. Accessibility audits are omitted (they overlap with axe-core).')}</p>
<table class="sortable">
<caption>${t('Top @n Lighthouse recommendations spanning ≥2 sites.', { '@n': lhFleet.length })}</caption>
<thead><tr>
  <th scope="col">${t('Recommendation')}</th>
  <th scope="col">${t('Category')}</th>
  <th scope="col" class="num">${t('Sites')}</th>
  <th scope="col" class="num">${t('Pages')}</th>
  <th scope="col" class="num">${t('Est. saving')}</th>
</tr></thead>
<tbody>${lhFleet
        .map((e) => {
          const saving = [fmtSavingsBytes(e.savingsBytes), e.savingsMs ? `${(e.savingsMs / 1000).toFixed(1)}s` : '']
            .filter(Boolean).join(' · ') || '—';
          return `<tr>
  <th scope="row">${lhTitle(e.title)}</th>
  <td>${esc(catLabel(e.category))}</td>
  <td class="num">${e.sites}</td>
  <td class="num">${e.pages}</td>
  <td class="num">${saving}</td>
</tr>`;
        })
        .join('\n')}</tbody>
</table>
</section>`;
  }

  // Fleet-wide recurring patterns: the same pattern_id (same underlying
  // axe/Alfa rule) appearing on multiple independent domains is the
  // strongest signal of a shared CMS template, design-system component, or
  // widget bug — issue #221. Ranked by fix leverage (sites × severity ×
  // pages), not raw count, so a moderate issue hitting many sites can
  // outrank a critical issue confined to one.
  const mergedPatterns = mergeFleetPatterns(active.map((d) => ({ target: d.target, bugs: d.bugs ?? [] })));
  const requiredPatterns = rankFleetPatterns(mergedPatterns.filter((p) => p.required), { minSites: 2, limit: 25 });
  const beyondPatterns = rankFleetPatterns(mergedPatterns.filter((p) => !p.required), { minSites: 2, limit: 25 });
  const patternRows = (list) => list
    .map((p) => `<tr>
  <th scope="row"><a href="reports/${esc(p.representative.key)}/${esc(p.representative.week)}/index.html">${esc(p.rule_label)}</a></th>
  <td>${requirementCell(p)}</td>
  <td><span class="sev-badge">${esc(t(p.severity))}</span></td>
  <td>${esc(t(p.likely_source ?? 'unknown'))}</td>
  <td class="num">${p.sites}</td>
  <td class="num">${p.pages}</td>
</tr>`)
    .join('\n');
  const patternHead = (secondCol) => `<thead><tr>
  <th scope="col">${t('Pattern')}</th>
  <th scope="col">${secondCol}</th>
  <th scope="col">${t('Severity')}</th>
  <th scope="col">${t('Likely source')}</th>
  <th scope="col" class="num">${t('Sites')}</th>
  <th scope="col" class="num">${t('Pages')}</th>
</tr></thead>`;
  let patternsSection = '';
  if (requiredPatterns.length || beyondPatterns.length) {
    patternsSection = `
<section aria-labelledby="h-patterns">
${heading('h-patterns', t('Recurring patterns across domains'))}
<p class="meta">${t('The same underlying rule failing on multiple independent sites — the strongest signal of a shared CMS template, design-system component, or widget bug rather than a one-off content issue. Ranked by fix leverage: sites affected × severity × pages, not raw count.')}</p>
${requiredPatterns.length ? `<table class="sortable">
<caption>${t('Top @n required patterns spanning ≥2 sites.', { '@n': requiredPatterns.length })}</caption>
${patternHead(t('Requirement'))}
<tbody>${patternRows(requiredPatterns)}</tbody>
</table>` : `<p>${t('No required finding recurs on two or more sites.')}</p>`}
${beyondPatterns.length ? `<details>
<summary>${t('Beyond the requirements: @n AAA and best-practice patterns on two or more sites', { '@n': beyondPatterns.length })}</summary>
<p class="meta">${t('Not required for conformance. AAA criteria are aspirational stretch goals and best practices are advisory: worth doing, after the required findings above.')}</p>
<table class="sortable">
<caption>${t('Aspirational, best-practice and unmapped patterns spanning ≥2 sites.')}</caption>
${patternHead(t('Type'))}
<tbody>${patternRows(beyondPatterns)}</tbody>
</table>
</details>` : ''}
</section>`;
  }

  const body = `
<h1>${esc(h1)}</h1>
<p class="meta">${esc(intro)}</p>
${accessSection}
${active.length === 0
    ? (dashboard.length === 0 && !unscanned.some((u) => u.access?.level === 'blocked')
        ? `<p>${t('No scan data yet. The first weekly report appears after the first scheduled scans complete.')}</p>`
        : `<p>${t('No accessibility or sustainability data could be collected yet: every target is blocked (see above).')}</p>`)
    : `
<table>
<caption>${t('Domains ranked by automated accessibility health (axe). Scores and medians are snapshots over the last 7 days. Matched-page change compares the latest stored weeks on the same axe-tested URLs and engine version; this is not a conformance ranking.')}</caption>
<thead><tr><th scope="col">${t('Domain')}</th><th scope="col" class="num">${t('Score')}</th><th scope="col">${t('Matched-page change')}</th><th scope="col" class="num">${t('Pages audited (7d)')}</th><th scope="col" class="num">${t('Median axe / page')}</th><th scope="col" class="num">${t('Median Alfa / page')}</th><th scope="col">${t('Trend')}</th></tr></thead>
<tbody>${rows}</tbody>
</table>
<p class="score-caveat">${t('Scores describe the sampled axe-tested pages only. Missing data is not a zero-finding result. Samples and engine versions can differ; use matched-page evidence for changes, never scores as a pass/fail.')}</p>
${overlay}
${sustainTrend}
${worstSection}
${techFindingsSection}
${lighthouseFleetSection}
${patternsSection}`}
<section aria-labelledby="h-tools">
${heading('h-tools', t('Tools'))}
<ul>
  <li><a href="url-lookup.html"><strong>${t('URL error lookup')}</strong></a> — ${t('paste a URL or URL fragment and export all accessibility findings for that page as JSON, CSV, or JIRA-ready Markdown.')}</li>
</ul>
</section>
<section aria-labelledby="h-why">
${heading('h-why', t('Why this exists'))}
<p>${t('One-off audits go out of date. This ledger shows whether each site is becoming more accessible and lighter over time. It uses <a href="https://github.com/dequelabs/axe-core">axe-core</a> and <a href="https://github.com/Siteimprove/alfa">Alfa</a> (open source accessibility engines) and estimates page carbon with the <a href="https://sustainablewebdesign.org/">Sustainable Web Design</a> model. The scanner, data and reports are all open.')}</p>
<p>${t('This data is also available beyond the web page: a read-only <a href="api/v1/index.json">JSON API</a> (no auth, no server), a machine-discovery <a href="api/catalog.json">API catalog</a>, and for coding agents an <a href="llms.txt">llms.txt</a> guide plus a local <a href="@mcpUrl">MCP server</a>.', { '@mcpUrl': `${repoBlobBase()}/MCP.md` })}</p>
</section>`;
  return layout({ title: pageTitle, breadcrumb: '', body, depth: 0, page: 'index' });
}

/**
 * Standalone URL error lookup page — lets a user paste a URL (or URL
 * fragment) and see every accessibility finding on matching pages, plus
 * download the results as JSON, CSV, or JIRA-ready Markdown.
 *
 * domains: [{key, domain, week}] — the domains that have url-index.json files
 */
export function renderUrlLookup(domains) {
  const domainsJson = JSON.stringify(domains);
  const body = `
<h1>${t('URL error lookup')}</h1>
<p class="meta">${t('Search scanned pages by URL or URL fragment. Results come from the most recently scanned week for each domain. Includes axe-core, Alfa, and deprecated-HTML findings.')}</p>

<form id="lookup-form" class="lookup-form" autocomplete="off">
  <div class="lookup-row">
    <label for="url-input" class="lookup-label">${t('URL or fragment')}</label>
    <input type="search" id="url-input" name="url"
      class="lookup-input" placeholder="${esc(t('e.g. /medicare or cms.gov/provider'))}"
      spellcheck="false" required>
    <button type="submit" class="lookup-btn">${t('Search')}</button>
  </div>
  <details class="domain-picker" id="domain-picker">
    <summary>${t('Domains to search')} <span id="domain-count"></span></summary>
    <div class="domain-checks" id="domain-checks" role="group" aria-label="${esc(t('Select domains to search'))}"></div>
  </details>
</form>

<div id="status-msg" role="status" aria-live="polite" class="status-msg"></div>

<section id="results-section" hidden>
  <div class="results-header">
    <p id="results-count" class="meta"></p>
    <div class="export-controls">
      <button id="export-json" type="button">${t('Download JSON')}</button>
      <button id="export-csv" type="button">${t('Download CSV')}</button>
      <button id="export-jira" type="button">${t('Copy for JIRA')}</button>
      <span id="copy-msg" aria-live="polite" class="copy-msg"></span>
    </div>
  </div>
  <div id="results-list"></div>
</section>

<noscript><p class="note">${t('This tool requires JavaScript to load and filter scan data.')}</p></noscript>

<script>
(function () {
  'use strict';
  const DOMAINS = ${domainsJson};
  const API_BASE = 'api/v1/';
  const cache = new Map();

  // Server-side translated message templates; the script substitutes @tokens.
  var L = {
    selectDomain: ${JSON.stringify(t('Select at least one domain.'))},
    searching: ${JSON.stringify(t('Searching…'))},
    noMatch: ${JSON.stringify(t('No pages found matching “@q”.'))},
    resultsCount: ${JSON.stringify(t('@pages page(s), @violations violation(s) found.'))},
    noViolations: ${JSON.stringify(t('No violations found on this page.'))},
    nViolations: ${JSON.stringify(t('@n violation(s)'))},
    nInstances: ${JSON.stringify(t('@n instance(s)'))},
    ruleDocs: ${JSON.stringify(t('rule docs'))},
    copied: ${JSON.stringify(t('Copied!'))},
    jiraIssues: ${JSON.stringify(t('Accessibility issues:'))},
    jiraMeta: ${JSON.stringify(t('**Scanned:** @week | **Domain:** @domain | **HTTP status:** @status'))},
    jiraNoViol: ${JSON.stringify(t('_No violations found on this page._'))},
    jiraEngineRule: ${JSON.stringify(t('- **Engine:** @engine | **Rule ID:**'))},
    jiraWcag: ${JSON.stringify(t('- **WCAG:** @wcag'))},
    jiraRuleDocs: ${JSON.stringify(t('- **Rule docs:** @url'))},
    jiraInstances: ${JSON.stringify(t('- **Instances on page:** @n'))},
    jiraFailing: ${JSON.stringify(t('**Failing element:**'))},
    jiraGenerated: ${JSON.stringify(t('_Generated by [VITAL](https://github.com/mgifford/vital-core)_'))}
  };

  // ── DOM refs ──────────────────────────────────────────────────────
  const form       = document.getElementById('lookup-form');
  const input      = document.getElementById('url-input');
  const statusEl   = document.getElementById('status-msg');
  const resultsEl  = document.getElementById('results-section');
  const countEl    = document.getElementById('results-count');
  const listEl     = document.getElementById('results-list');
  const checksEl   = document.getElementById('domain-checks');
  const domainCount= document.getElementById('domain-count');
  const copyMsg    = document.getElementById('copy-msg');

  // ── Build domain checkboxes ───────────────────────────────────────
  DOMAINS.forEach(function (d) {
    var label = document.createElement('label');
    label.className = 'domain-check-label';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.name = 'domain';
    cb.value = d.key;
    cb.checked = true;
    cb.addEventListener('change', updateDomainCount);
    label.appendChild(cb);
    label.appendChild(document.createTextNode(' ' + d.domain));
    checksEl.appendChild(label);
  });
  updateDomainCount();

  function updateDomainCount() {
    var checked = checksEl.querySelectorAll('input:checked').length;
    domainCount.textContent = '(' + checked + '/' + DOMAINS.length + ')';
  }

  function selectedKeys() {
    return Array.from(checksEl.querySelectorAll('input:checked')).map(function (cb) { return cb.value; });
  }

  // ── Fetch & cache ─────────────────────────────────────────────────
  function loadIndex(key) {
    if (cache.has(key)) return Promise.resolve(cache.get(key));
    return fetch(API_BASE + key + '/url-index.json')
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        cache.set(key, data);
        return data;
      })
      .catch(function (e) {
        console.warn('Failed to load', key, e);
        return null;
      });
  }

  // ── Search ────────────────────────────────────────────────────────
  // Mirrors urlMatchKey() in src/lib/urls.js: a page is found however its
  // address is written (http or https, apex or www., with a fragment or a
  // trailing slash), since stored URLs keep whatever form was scanned.
  function matchKey(s) {
    return String(s).toLowerCase().trim().replace(/^[a-z][a-z0-9+.-]*:\\/\\//, '').replace(/^www\\./, '').replace(/#.*$/, '');
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var q = matchKey(input.value).replace(/(.)\\/$/, '$1');
    if (!q) return;

    var keys = selectedKeys();
    if (keys.length === 0) {
      statusEl.textContent = L.selectDomain;
      return;
    }

    statusEl.textContent = L.searching;
    resultsEl.hidden = true;

    Promise.all(keys.map(function (k) { return loadIndex(k); }))
      .then(function (indexes) {
        var results = [];
        indexes.forEach(function (idx) {
          if (!idx) return;
          idx.pages.forEach(function (p) {
            if (matchKey(p.url).includes(q)) {
              results.push(Object.assign({}, p, { domain: idx.domain, week: idx.week }));
            }
          });
        });
        showResults(results, input.value.trim());
      });
  });

  // ── Render results ────────────────────────────────────────────────
  var lastResults = [];

  // Results are built with DOM APIs (createElement/textContent), not innerHTML,
  // so scan-derived strings (URLs, rule ids, HTML snippets) can never be parsed
  // as markup — defence-in-depth beyond escaping.
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function elem(tag, opts) {
    var n = document.createElement(tag);
    if (opts) {
      if (opts.cls) n.className = opts.cls;
      if (opts.text != null) n.textContent = opts.text;
      if (opts.href != null) n.setAttribute('href', opts.href);
      if (opts.title != null) n.setAttribute('title', opts.title);
    }
    return n;
  }

  function showResults(results, q) {
    lastResults = results;
    statusEl.textContent = '';
    clear(listEl);

    if (results.length === 0) {
      countEl.textContent = L.noMatch.replace('@q', q);
      resultsEl.hidden = false;
      return;
    }

    var total = results.reduce(function (n, p) { return n + p.violations.length; }, 0);
    countEl.textContent = L.resultsCount.replace('@pages', results.length).replace('@violations', total);

    results.forEach(function (p) { listEl.appendChild(renderPage(p)); });
    resultsEl.hidden = false;
  }

  function severityClass(sev) {
    if (!sev) return '';
    return 'sev-' + sev.toLowerCase();
  }

  function renderPage(p) {
    var violationCount = p.violations.length;
    var details = elem('details', { cls: 'bug' });
    details.open = true;

    var summary = elem('summary', { cls: 'page-result-summary' });
    summary.appendChild(elem('a', { cls: 'url', href: p.url, title: p.url, text: p.url }));
    summary.appendChild(document.createTextNode(' '));
    summary.appendChild(elem('span', { cls: 'bug-meta',
      text: p.domain + ' · ' + p.week + ' · ' + p.status + ' · ' + L.nViolations.replace('@n', violationCount) }));
    details.appendChild(summary);

    if (violationCount === 0) {
      details.appendChild(elem('p', { cls: 'meta', text: L.noViolations }));
    } else {
      p.violations.forEach(function (v) { details.appendChild(renderViolation(v)); });
    }
    return details;
  }

  function renderViolation(v) {
    var wrap = elem('div', { cls: ('violation-item ' + severityClass(v.severity)).trim() });
    if (v.severity) wrap.appendChild(elem('span', { cls: 'sev-badge', text: v.severity }));
    wrap.appendChild(document.createTextNode(' '));
    wrap.appendChild(elem('strong', { text: v.help || v.rule_id }));
    wrap.appendChild(elem('br'));

    var meta = elem('span', { cls: 'bug-meta' });
    meta.appendChild(document.createTextNode(v.engine + ' · '));
    meta.appendChild(elem('code', { text: v.rule_id }));
    if (v.wcag.length) meta.appendChild(document.createTextNode(' · WCAG ' + v.wcag.join(', ')));
    meta.appendChild(document.createTextNode(' · ' + L.nInstances.replace('@n', v.count)));
    if (v.help_url) {
      meta.appendChild(document.createTextNode(' · '));
      meta.appendChild(elem('a', { href: v.help_url, text: L.ruleDocs }));
    }
    wrap.appendChild(meta);

    v.examples.forEach(function (ex) {
      if (ex.html || ex.target) wrap.appendChild(elem('pre', { text: ex.html || ex.target }));
    });
    return wrap;
  }

  // ── CSV helper ────────────────────────────────────────────────────
  function csvField(s) {
    var v = String(s ?? '');
    return /[",\\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }

  function rowToCsv(row) {
    return row.map(csvField).join(',');
  }

  // ── Export: JSON ──────────────────────────────────────────────────
  document.getElementById('export-json').addEventListener('click', function () {
    if (!lastResults.length) return;
    var blob = new Blob([JSON.stringify(lastResults, null, 2)], { type: 'application/json' });
    downloadBlob(blob, 'vital-url-lookup.json');
  });

  // ── Export: CSV ───────────────────────────────────────────────────
  document.getElementById('export-csv').addEventListener('click', function () {
    if (!lastResults.length) return;
    var headers = ['url','domain','week','http_status','engine','rule_id','severity','wcag','instances','help','help_url','example_target','example_html'];
    var rows = [headers];
    lastResults.forEach(function (p) {
      if (p.violations.length === 0) {
        rows.push([p.url, p.domain, p.week, p.status, '', '', '', '', '', '', '', '', '']);
        return;
      }
      p.violations.forEach(function (v) {
        var ex = v.examples[0] || { target: '', html: '' };
        rows.push([p.url, p.domain, p.week, p.status,
          v.engine, v.rule_id, v.severity || '', v.wcag.join(' | '), v.count,
          v.help || '', v.help_url || '', ex.target, ex.html]);
      });
    });
    var csv = rows.map(rowToCsv).join('\\n') + '\\n';
    downloadBlob(new Blob([csv], { type: 'text/csv' }), 'vital-url-lookup.csv');
  });

  // ── Export: JIRA Markdown ─────────────────────────────────────────
  document.getElementById('export-jira').addEventListener('click', function () {
    if (!lastResults.length) return;
    var lines = [];
    lastResults.forEach(function (p) {
      lines.push('# ' + L.jiraIssues + ' ' + p.url);
      lines.push(L.jiraMeta.replace('@week', p.week).replace('@domain', p.domain).replace('@status', p.status));
      lines.push('');
      if (p.violations.length === 0) {
        lines.push(L.jiraNoViol);
      } else {
        p.violations.forEach(function (v) {
          var sev = v.severity ? '[' + v.severity + '] ' : '';
          lines.push('## ' + sev + (v.help || v.rule_id));
          lines.push(L.jiraEngineRule.replace('@engine', v.engine) + ' \`' + v.rule_id + '\`');
          if (v.wcag.length) lines.push(L.jiraWcag.replace('@wcag', v.wcag.join(', ')));
          if (v.help_url) lines.push(L.jiraRuleDocs.replace('@url', v.help_url));
          lines.push(L.jiraInstances.replace('@n', v.count));
          var shownExample = false;
          v.examples.forEach(function (ex) {
            if (!shownExample && (ex.html || ex.target)) {
              lines.push('');
              lines.push(L.jiraFailing);
              lines.push('');
              lines.push('\`\`\`html');
              lines.push(ex.html || ex.target);
              lines.push('\`\`\`');
              shownExample = true;
            }
          });
          lines.push('');
        });
      }
      lines.push('---');
      lines.push('');
    });
    lines.push(L.jiraGenerated);
    var text = lines.join('\\n');
    navigator.clipboard.writeText(text).then(function () {
      copyMsg.textContent = L.copied;
      setTimeout(function () { copyMsg.textContent = ''; }, 2000);
    }).catch(function () {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      copyMsg.textContent = L.copied;
      setTimeout(function () { copyMsg.textContent = ''; }, 2000);
    });
  });

  // ── Blob download helper ──────────────────────────────────────────
  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
})();
</script>`;
  return layout({ title: `${t('URL error lookup')} — vital-scans`, breadcrumb: '', body, depth: 0, page: 'url-lookup' });
}

export function writeAsset(docsDir) {
  fs.writeFileSync(path.join(docsDir, 'style.css'), CSS);
  fs.writeFileSync(path.join(docsDir, FAVICON_FILENAME), FAVICON_SVG);
  const faviconPng = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'assets/favicon.png');
  if (fs.existsSync(faviconPng)) fs.copyFileSync(faviconPng, path.join(docsDir, FAVICON_PNG_FILENAME));
  // Serve the vendored ParaCharts runtime first-party (AGPL-3.0). Charts are
  // progressively enhanced: the static SVG + table render without it; this
  // bundle is lazy-imported only on report pages to upgrade them. Copied as a
  // build artifact (never committed to docs/), like style.css.
  const vendorBundle = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../vendor/paracharts/paracharts.js');
  if (INTERACTIVE_CHARTS && fs.existsSync(vendorBundle)) {
    fs.copyFileSync(vendorBundle, path.join(docsDir, 'paracharts.js'));
  }
}

const CSS = `/* vital-scans ledger. System fonts only; ~2 KB; honors user color scheme. */
:root {
  --ink: #1c2326; --paper: #fbfaf7; --accent: #00585c; --rule: #c9c4b8;
  --better: #1d5c2f; --worse: #8c2f1b; --muted: #5a6166;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) { --ink: #e8e6e1; --paper: #14181a; --accent: #6fd2d6; --rule: #3a4145;
          --better: #8fd6a0; --worse: #f0a48d; --muted: #9aa3a8; }
}
/* Manual overrides (mirror the values above) win over the OS preference. */
:root[data-theme="light"] { --ink: #1c2326; --paper: #fbfaf7; --accent: #00585c; --rule: #c9c4b8;
          --better: #1d5c2f; --worse: #8c2f1b; --muted: #5a6166; }
:root[data-theme="dark"] { --ink: #e8e6e1; --paper: #14181a; --accent: #6fd2d6; --rule: #3a4145;
          --better: #8fd6a0; --worse: #f0a48d; --muted: #9aa3a8; }
* { box-sizing: border-box; }
.theme-toggle { display: inline-flex; align-items: center; gap: .35rem; margin-top: .5rem;
  background: transparent; color: var(--ink); border: 1px solid var(--rule); border-radius: 4px;
  padding: .3rem .6rem; font: inherit; font-size: .85rem; cursor: pointer; }
.theme-toggle:hover { border-color: var(--accent); }
.theme-toggle:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.theme-toggle .icon-sun { display: none; }
.theme-toggle .icon-moon { display: inline; }
:root[data-theme="dark"] .theme-toggle .icon-sun,
.theme-toggle[aria-pressed="true"] .icon-sun { display: inline; }
:root[data-theme="dark"] .theme-toggle .icon-moon,
.theme-toggle[aria-pressed="true"] .icon-moon { display: none; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .theme-toggle .icon-sun { display: inline; }
  :root:not([data-theme="light"]) .theme-toggle .icon-moon { display: none; }
}
body { margin: 0 auto; max-width: 72rem; padding: 1rem 1.25rem 3rem;
  font-family: ui-sans-serif, system-ui, sans-serif; line-height: 1.55;
  color: var(--ink); background: var(--paper); }
a { color: var(--accent); }
a:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.skip { position: absolute; left: -999px; }
.skip:focus { left: 1rem; top: 1rem; background: var(--paper); padding: .5rem 1rem;
  border: 2px solid var(--accent); z-index: 1; }
header { border-bottom: 3px double var(--rule); padding-bottom: .5rem; margin-bottom: 1.5rem; }
.brand { font-variant: small-caps; letter-spacing: .06em; font-size: 1.1rem; margin: 0; }
.brand a { display: inline-flex; align-items: center; gap: .4rem; text-decoration: none; color: var(--ink); font-weight: 700; }
.brand-mark { width: 1.75rem; height: 1.75rem; border-radius: 4px; flex: none; }
.tag { color: var(--muted); font-size: .85rem; letter-spacing: .1em; }
.crumbs { list-style: none; padding: 0; margin: .25rem 0 0; font-size: .9rem; }
.crumbs li { display: inline; }
.crumbs li + li::before { content: " / "; color: var(--muted); }
h1 { font-size: 1.6rem; line-height: 1.2; }
h2 { font-size: 1.2rem; border-bottom: 1px solid var(--rule); padding-bottom: .2rem; margin-top: 2.5rem; scroll-margin-top: 1rem; }
/* Shareable heading anchor: a "#" that appears on hover/focus. The glyph
   is a CSS ::before so it is never part of the heading's copyable text. */
.anchor { float: left; margin-left: -1.1em; padding-right: .3em; color: var(--rule);
  text-decoration: none; opacity: 0; transition: opacity .1s, color .1s; }
.anchor::before { content: "#"; }
h2:hover .anchor, h2:focus-within .anchor, .anchor:focus { opacity: 1; color: var(--accent); }
@media (max-width: 40rem) { .anchor { float: none; margin-left: 0; } }
/* Long URLs: truncate with ellipsis, full URL on hover/focus (title);
   the text stays fully selectable so it copies in full. */
.url { display: inline-block; max-width: 28rem; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; vertical-align: bottom; }
td .url, th .url { max-width: 22rem; }
.subnav { display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem 1.25rem; margin: .25rem 0 1rem; }
.subnav ul { list-style: none; display: flex; flex-wrap: wrap; gap: .25rem 1rem; padding: 0; margin: 0; font-size: .95rem; }
.subnav li[aria-current="page"] { font-weight: 700; }
.subnav-group { display: flex; flex-direction: column; gap: .1rem; }
.subnav-heading { margin: 0; font-size: .72rem; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
.lang-switch { margin-top: .4rem; font-size: .9rem; }
.lang-switch ul { list-style: none; display: flex; flex-wrap: wrap; gap: .15rem .6rem; padding: 0; margin: 0; }
.lang-switch li { display: inline; }
.lang-switch li + li { border-left: 1px solid var(--rule); padding-left: .6rem; }
.lang-current { font-weight: 700; }
.sort-btn { background: none; border: 0; padding: 0; margin: 0; font: inherit; color: inherit;
  text-transform: inherit; letter-spacing: inherit; cursor: pointer; }
.sort-btn:hover, .sort-btn:focus-visible { color: var(--accent); }
.sort-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.meta, .note { color: var(--muted); }
.note { border-left: 4px solid var(--rule); padding-left: .75rem; }
.access-notice { border-left: 4px solid var(--worse); padding: .35rem .75rem; margin: 1rem 0; }
.access-notice summary { cursor: pointer; font-weight: 600; }
.access-notice summary:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.access-notice ul { margin: .5rem 0; }
.access-flag { color: var(--worse); font-size: .85rem; white-space: nowrap; }
.callout-win { border-left: 4px solid var(--better); padding: .25rem 1rem; margin: 1rem 0;
  background: color-mix(in srgb, var(--better) 8%, transparent); border-radius: 2px; }
.callout-win h2 { color: var(--better); border-bottom: none; margin-top: .75rem; }
.deltas { grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); }
.deltas .stat-better dd { color: var(--better); }
.deltas .stat-worse dd { color: var(--worse); }
.drilldown { border-top: 1px solid var(--rule); margin: .5rem 0; }
.drilldown > summary { cursor: pointer; list-style-position: outside; }
.drilldown > summary > .drill-title { display: inline; font-size: 1.15rem; border-bottom: none; }
.drill-count { color: var(--muted); font-weight: 400; font-size: .85rem; }
.drill-body { padding-left: .25rem; }
.streaks { list-style: none; display: flex; flex-wrap: wrap; gap: .4rem .6rem; padding: 0; margin: .5rem 0; }
.streak-badge { border: 1px solid var(--better); color: var(--better); border-radius: 2px;
  padding: .1rem .5rem; font-size: .85rem; white-space: nowrap; }
.triage-progress { font-weight: 600; margin: .5rem 0; }
.progress-sub { font-size: 1rem; margin: .75rem 0 .25rem; border-bottom: none; }
.fixed-list { margin: .25rem 0; padding-left: 1.1rem; }
.fixed-list li { margin: .15rem 0; }
.fixed-list-unconfirmed { color: var(--muted); }
.pattern-id { font-family: ui-monospace, monospace; font-size: .8rem; }
.ledger { display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr));
  gap: .75rem 2rem; margin: 1rem 0; }
.ledger div { border-top: 1px solid var(--rule); padding-top: .4rem; }
.ledger dt { font-size: .85rem; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
.ledger dd { margin: 0; font-size: 1.4rem; font-variant-numeric: tabular-nums; }
.delta { font-size: .85rem; padding: 0 .35rem; border: 1px solid currentColor; border-radius: 2px;
  white-space: nowrap; vertical-align: middle; }
.delta.worse { color: var(--worse); }
.delta.better { color: var(--better); }
.delta.same { color: var(--muted); }
table { border-collapse: collapse; width: 100%; margin: 1rem 0; font-size: .95rem; }
.table-scroll { overflow-x: auto; }
.table-scroll:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
caption { text-align: left; color: var(--muted); font-size: .85rem; padding-bottom: .4rem; }
th, td { text-align: left; padding: .45rem .6rem; border-bottom: 1px solid var(--rule);
  vertical-align: top; }
thead th { border-bottom: 2px solid var(--ink); font-size: .8rem; text-transform: uppercase;
  letter-spacing: .05em; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
th.num button { width: 100%; text-align: right; }
tbody th[scope="row"] { font-weight: 600; }
.spark { color: var(--accent); vertical-align: middle; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip-path: inset(50%); white-space: nowrap; }
footer { margin-top: 3rem; border-top: 3px double var(--rule); padding-top: 1rem;
  font-size: .85rem; color: var(--muted); }
.scorecard { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1rem;
  border: 1px solid var(--rule); border-left: 5px solid var(--accent); border-radius: 4px;
  padding: .8rem 1rem; margin: 1rem 0; }
.scorecard .score-label { flex-basis: 100%; font-weight: 700; }
.scorecard .grade { font-size: 2rem; font-weight: 700; line-height: 1;
  padding: .1rem .5rem; border-radius: 4px; border: 2px solid currentColor; }
.grade-A { color: var(--better); } .grade-B { color: var(--better); }
.grade-C { color: var(--muted); } .grade-D { color: var(--worse); } .grade-F { color: var(--worse); }
.scorecard .score { font-size: 1.6rem; font-variant-numeric: tabular-nums; }
.scorecard .score-max { font-size: .9rem; color: var(--muted); }
.scorecard .band { font-size: 1rem; color: var(--muted); margin-left: .25rem; }
.scorecard .score-detail { flex: 1 1 16rem; }
.scorecard .score-caveat, p.score-caveat { color: var(--muted); font-size: .85rem; flex-basis: 100%; }
.traj { white-space: nowrap; font-size: .9rem; }
.traj-improving { color: var(--better); } .traj-worsening { color: var(--worse); } .traj-stable { color: var(--muted); }
.chart { margin: 1.25rem 0; }
.chart figcaption { color: var(--muted); font-size: .9rem; margin-bottom: .25rem; }
.linechart { width: 100%; height: auto; color: var(--accent); }
.linechart .axis { fill: var(--muted); font-size: 11px; }
.checklist { list-style: none; padding: 0; margin: .5rem 0; }
.checklist li { padding: .2rem 0; }
.checklist .check { display: inline-block; width: 1.2em; font-weight: 700; }
.checklist li.pass .check { color: var(--better); }
.checklist li.fail .check { color: var(--worse); }
.pwa-badge { display: inline-block; font-weight: 700; }
.pwa-badge.pwa-pass { color: var(--better); }
.pwa-badge.pwa-fail { color: var(--worse); }
.pwa-badge.pwa-partial { color: var(--muted); }
@media (prefers-reduced-motion: no-preference) { a { transition: color .15s; } }
.bug-filter { margin: .75rem 0 1rem; padding: .75rem .9rem; border: 1px solid var(--rule);
  border-radius: 2px; background: color-mix(in srgb, var(--accent) 5%, transparent); }
.bug-filter-row { display: flex; flex-wrap: wrap; gap: .75rem 1.25rem; align-items: end; }
.bug-filter label { display: flex; flex-direction: column; gap: .2rem; font-size: .85rem; font-weight: 600; }
.bug-filter-check { flex-direction: row; align-items: center; gap: .4rem; }
.bug-filter select { font: inherit; padding: .25rem .4rem; min-width: 12rem; }
.bug-filter button { font: inherit; padding: .3rem .7rem; cursor: pointer; }
.bug-filter-count { margin: .6rem 0 0; font-size: .85rem; color: var(--muted); }
.bug-filter-empty { padding: .9rem; border: 1px dashed var(--rule); border-radius: 2px; color: var(--muted); }
.scope-of-analysis { margin: 1rem 0; padding: .75rem .9rem; border: 1px solid var(--rule); border-radius: 2px; }
.scope-nav { display: flex; flex-wrap: wrap; gap: .5rem 1.25rem; list-style: none; padding: 0; }
.scope-nav a { display: inline-block; min-height: 24px; padding: .25rem 0; }
.scope-component { margin: .75rem 0; }
.exclusion-banner { margin: 1rem 0 1.25rem; padding: .75rem .9rem; border: 2px solid var(--accent);
  border-radius: 2px; background: color-mix(in srgb, var(--accent) 8%, transparent); }
.exclusion-banner p { margin: 0; font-size: .95rem; }
.exclusion-banner code { background: color-mix(in srgb, var(--ink) 12%, transparent); padding: .2rem .35rem;
  border-radius: 2px; font-family: monospace; font-size: .9em; }
.exclusion-banner a { font-weight: 600; }
.exclude-box { margin: 1rem 0 1.25rem; border: 1px solid var(--rule); border-radius: 3px; padding: 0 .9rem; }
.exclude-box > summary { cursor: pointer; padding: .6rem 0; font-weight: 600; }
.exclude-box[open] > summary { border-bottom: 1px solid var(--rule); margin-bottom: .6rem; }
.exclude-count { color: var(--muted); font-weight: 400; font-size: .85rem; }
.exclude-body { padding-bottom: .8rem; }
.exclude-label { display: block; font-size: .78rem; font-weight: 600; text-transform: uppercase;
  letter-spacing: .05em; color: var(--muted); margin: .4rem 0 .25rem; }
.exclude-input { width: 100%; box-sizing: border-box; font-family: monospace; font-size: .9rem;
  padding: .4rem .5rem; border: 1px solid var(--rule); border-radius: 2px; background: var(--paper); color: var(--ink); }
.exclude-actions { display: flex; align-items: center; flex-wrap: wrap; gap: .4rem .6rem; margin-top: .5rem; }
.exclude-export-actions { margin-top: .6rem; padding-top: .6rem; border-top: 1px solid var(--rule); }
.exclude-export-label { display: inline; margin: 0; }
.exclude-export-note { flex-basis: 100%; margin: .1rem 0 0; font-size: .8rem; }
.linkish { background: none; border: none; padding: 0; font: inherit; color: var(--accent);
  font-weight: 600; cursor: pointer; text-decoration: underline; }
.overflow-findings { margin: 1.25rem 0; border: 1px solid var(--rule); border-radius: 3px; padding: 0 .9rem; }
.overflow-findings > summary { cursor: pointer; font-weight: 600; padding: .6rem 0; }
.overflow-findings table { width: 100%; font-size: .9rem; margin-bottom: .8rem; }
.bug { border: 1px solid var(--rule); border-left-width: 4px; border-radius: 2px;
  margin: .6rem 0; padding: 0 .9rem; }
.bug > summary { cursor: pointer; padding: .6rem 0; font-weight: 600; scroll-margin-top: 2rem; }
.bug[open] > summary { border-bottom: 1px solid var(--rule); margin-bottom: .6rem; }
.bug > summary.target-bug, .overflow-findings tr.target-bug { outline: 4px solid var(--accent); outline-offset: 2px; }
.bug-permalink { opacity: 0; text-decoration: none; color: var(--accent); font-weight: 700;
  padding: 0 .2rem; margin-right: .1rem; border-radius: 2px; }
.bug > summary:hover .bug-permalink, .bug-permalink:focus { opacity: 1; }
.bug-permalink:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
@media (prefers-reduced-motion: no-preference) { .bug-permalink { transition: opacity .1s ease-in; } }
.engine-findings > summary { cursor: pointer; font-weight: 600; padding: .4rem 0; }
.bug.sev-critical { border-left-color: var(--worse); }
.bug.sev-serious { border-left-color: var(--worse); }
.bug.sev-moderate { border-left-color: var(--accent); }
.bug.sev-minor { border-left-color: var(--muted); }
.sev-badge { display: inline-block; font-size: .75rem; font-weight: 700; text-transform: uppercase;
  letter-spacing: .05em; padding: 0 .4rem; border: 1px solid currentColor; border-radius: 2px;
  vertical-align: middle; margin-right: .4rem; }
.sev-critical .sev-badge, .sev-serious .sev-badge { color: var(--worse); }
.sev-moderate .sev-badge { color: var(--accent); }
.sev-minor .sev-badge { color: var(--muted); }
.wcag-badge { display: inline-block; font-size: .72rem; font-weight: 600; padding: 0 .4rem;
  border-radius: 2px; vertical-align: middle; margin-right: .35rem;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); }
.wcag-badge[data-cat="best-practice"] { background: color-mix(in srgb, var(--muted) 12%, transparent);
  color: var(--muted); border-color: color-mix(in srgb, var(--muted) 35%, transparent); }
.source-badge { display: inline-block; font-size: .72rem; font-weight: 600; padding: 0 .4rem;
  border-radius: 2px; vertical-align: middle; margin-left: .35rem; border: 1px solid; }
.source-badge.source-template { color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 35%, transparent);
  background: color-mix(in srgb, var(--accent) 8%, transparent); }
.source-badge.source-content { color: var(--muted);
  border-color: color-mix(in srgb, var(--muted) 35%, transparent);
  background: color-mix(in srgb, var(--muted) 8%, transparent); }
.training-priorities { border: 1px solid var(--rule); border-radius: 4px; padding: 1rem 1.25rem; margin: 1.25rem 0; }
.training-priorities h2 { font-size: 1.1rem; margin: 0 0 .5rem; }
.tp-table { border-collapse: collapse; width: 100%; font-size: .9rem; margin-top: .75rem; }
.tp-table th, .tp-table td { padding: .3rem .6rem; border-bottom: 1px solid var(--rule); text-align: left; }
.tp-table th { font-size: .78rem; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
.tp-table th.num, .tp-table td.num { text-align: right; }
.tp-inconsistency { font-size: .78rem; color: var(--warn, #b45309); background: color-mix(in srgb, var(--warn, #b45309) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--warn, #b45309) 30%, transparent); border-radius: 2px; padding: 0 .35rem; }
.tp-advice { background: color-mix(in srgb, var(--accent) 6%, transparent); border-left: 3px solid var(--accent);
  padding: .6rem .9rem; font-size: .9rem; border-radius: 0 3px 3px 0; margin-bottom: .75rem; }
.tech-tip { background: color-mix(in srgb, var(--accent) 5%, transparent); border-left: 3px solid color-mix(in srgb, var(--accent) 50%, var(--muted));
  padding: .45rem .75rem; font-size: .9rem; border-radius: 0 3px 3px 0; margin: .4rem 0; }
/* Triage block at the bottom of each expanded bug */
.triage-block { display: flex; flex-wrap: wrap; gap: .6rem 1.5rem; padding: .6rem .9rem .6rem .85rem;
  border: 1px solid color-mix(in srgb, #6d28d9 25%, var(--rule));
  border-left: 4px solid #6d28d9; border-radius: 0 4px 4px 0;
  background: color-mix(in srgb, #6d28d9 4%, var(--bg)); margin-top: .85rem; }
.triage-label { display: flex; flex-direction: column; gap: .25rem; font-size: .78rem;
  color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
.triage-notes-label { flex: 1; min-width: 18rem; }
.triage-status { font-size: .9rem; font-weight: 400; border: 1px solid var(--rule);
  border-radius: 3px; padding: .2rem .4rem; background: var(--bg); color: var(--fg); cursor: pointer; }
.triage-notes { font-size: .9rem; font-weight: 400; border: 1px solid var(--rule); border-radius: 3px;
  padding: .3rem .5rem; background: var(--bg); color: var(--fg); width: 100%; resize: vertical; }
/* Status badge shown in collapsed summary */
.triage-badge { display: inline-block; font-size: .7rem; font-weight: 700; padding: 0 .4rem;
  border-radius: 2px; vertical-align: middle; margin-left: .35rem; border: 1px solid; }
.triage-badge[data-status="valid"]          { color: #166534; background: #dcfce7; border-color: #86efac; }
.triage-badge[data-status="false-positive"] { color: #92400e; background: #fef3c7; border-color: #fcd34d; }
.triage-badge[data-status="duplicate"]      { color: #1e40af; background: #dbeafe; border-color: #93c5fd; }
.triage-badge[data-status="wont-fix"]       { color: var(--muted); background: color-mix(in srgb, var(--muted) 10%, transparent);
  border-color: color-mix(in srgb, var(--muted) 30%, transparent); }
.triage-badge[data-status="deferred"]       { color: #6d28d9; background: #ede9fe; border-color: #c4b5fd; }
/* Triage export/import toolbar */
.triage-io { display: flex; align-items: center; flex-wrap: wrap; gap: .4rem .75rem;
  padding: .45rem .6rem; margin-bottom: .6rem; background: color-mix(in srgb, var(--muted) 6%, transparent);
  border: 1px solid var(--rule); border-radius: 4px; font-size: .85rem; }
.triage-io-label { color: var(--muted); font-weight: 600; font-size: .78rem; text-transform: uppercase; letter-spacing: .05em; }
.triage-btn { display: inline-block; cursor: pointer; border: 1px solid var(--rule); border-radius: 3px;
  background: var(--bg); color: var(--fg); padding: .2rem .6rem; font-size: .85rem;
  font-family: inherit; line-height: 1.4; }
.triage-btn:hover { border-color: var(--accent); color: var(--accent); }
.triage-io-status { font-size: .82rem; color: var(--muted); font-style: italic; }
.next-action-row pre { margin: .35rem 0 0; max-width: 42rem; }
.next-action-controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: .35rem .5rem; min-width: 20rem; }
.next-action-controls .triage-label { font-size: .72rem; }
.next-action-controls input,
.next-action-controls select { font-size: .85rem; border: 1px solid var(--rule); border-radius: 3px; padding: .2rem .35rem; background: var(--bg); color: var(--fg); }
.action-copy-wrap { display: flex; align-items: end; gap: .35rem; }
.bug-meta { font-weight: 400; color: var(--muted); font-size: .85rem; }
.bug-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: .3rem 1.5rem; margin: .3rem 0; }
.bug-fields div { border-top: 1px solid var(--rule); padding-top: .25rem; }
.bug-fields dt { font-size: .8rem; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
.bug-fields dd { margin: 0; }
.bug-label { font-size: .8rem; color: var(--muted); text-transform: uppercase; letter-spacing: .04em;
  margin: .8rem 0 .2rem; }
.bug-placeholder { color: var(--muted); font-style: italic; }
.bug pre { background: color-mix(in srgb, var(--ink) 6%, transparent); padding: .6rem .8rem;
  border-radius: 2px; overflow-x: auto; font-size: .85rem; }
.error { color: var(--worse); font-weight: 600; }
.lookup-form { margin: 1.25rem 0; }
.lookup-row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: flex-end; margin-bottom: .75rem; }
.lookup-label { display: block; font-size: .85rem; font-weight: 600; margin-bottom: .25rem; width: 100%; }
.lookup-input { flex: 1 1 20rem; font: inherit; padding: .45rem .6rem; border: 1px solid var(--rule);
  border-radius: 2px; background: var(--paper); color: var(--ink); min-width: 0; }
.lookup-input:focus { outline: 3px solid var(--accent); outline-offset: 2px; border-color: var(--accent); }
.lookup-btn { font: inherit; padding: .45rem 1rem; cursor: pointer; border: 1px solid var(--accent);
  border-radius: 2px; background: var(--accent); color: var(--paper); white-space: nowrap; }
.lookup-btn:hover { filter: brightness(1.1); }
.lookup-btn:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.domain-picker { border: 1px solid var(--rule); border-radius: 2px; padding: .4rem .75rem; margin-top: .5rem; }
.domain-picker > summary { cursor: pointer; font-size: .9rem; font-weight: 600; list-style: none; padding: .2rem 0; }
.domain-picker > summary::-webkit-details-marker { display: none; }
.domain-checks { display: flex; flex-wrap: wrap; gap: .35rem .9rem; padding: .5rem 0; }
.domain-check-label { display: flex; align-items: center; gap: .3rem; font-size: .85rem; cursor: pointer; }
.status-msg { color: var(--muted); font-size: .9rem; margin: .5rem 0; min-height: 1.2em; }
.results-header { display: flex; flex-wrap: wrap; align-items: baseline; gap: .5rem 1.5rem; margin: 1rem 0 .5rem; }
.export-controls { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; }
.export-controls button { font: inherit; font-size: .85rem; padding: .3rem .7rem; cursor: pointer;
  border: 1px solid var(--rule); border-radius: 2px; background: var(--paper); color: var(--ink); }
.export-controls button:hover { border-color: var(--accent); color: var(--accent); }
.export-controls button:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.copy-msg { font-size: .85rem; color: var(--better); }
.page-result-summary { cursor: pointer; padding: .6rem 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: .3rem .6rem; }
.violation-item { border-top: 1px solid var(--rule); padding: .5rem 0; }
.violation-item + .violation-item { padding-top: .5rem; }
/* Finding Explorer: static index stays usable without JavaScript; filters and
   the detail panel are the enhancement. No colour-only meaning. */
.explorer-filters { display: flex; flex-wrap: wrap; gap: .75rem 1rem; align-items: end; margin: 1rem 0; }
.explorer-filters[hidden] { display: none; }
.explorer-field { display: flex; flex-direction: column; gap: .25rem; min-width: 11rem; }
.explorer-field label { font-weight: 600; }
.explorer-field input, .explorer-field select { font: inherit; padding: .35rem .45rem; color: var(--ink);
  background: var(--paper); border: 1px solid var(--rule); border-radius: 3px; }
.explorer-field input:focus-visible, .explorer-field select:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.explorer-results { list-style: none; padding: 0; margin: 1rem 0; }
.explorer-results li { padding: .45rem 0; border-bottom: 1px solid var(--rule); }
.explorer-results a { display: block; }
.explorer-results .bug-meta { display: block; margin-top: .2rem; }
.explorer-detail { border: 2px solid var(--accent); border-radius: 4px; padding: 1rem; margin: 1.25rem 0; }
.explorer-detail:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.explorer-detail h3 { margin-top: 0; }
.live-inspect-help { margin: 1rem 0; scroll-margin-top: 6rem; }
.bookmarklet-visual { border: 1px solid var(--rule); border-radius: 4px; padding: .75rem 1rem; margin: .75rem 0; background: var(--surface, #f7f7f7); }
.bookmarklet-visual-bar { display: flex; align-items: center; gap: .75rem; flex-wrap: wrap; border-bottom: 1px solid var(--rule); padding-bottom: .5rem; }
.bookmarklet-visual-button { border: 2px solid var(--accent); border-radius: 4px; padding: .25rem .5rem; font-weight: 700; }
.bookmarklet-visual-arrow { font-size: 1.6rem; line-height: 1; }
.bookmarklet-visual-label { color: var(--muted); }
.bookmarklet-visual-hint { margin: .4rem 0 0; font-size: .9rem; color: var(--muted); }
.bookmarklet-steps { margin: .75rem 0; }
.bookmarklet-install { margin: 1rem 0; }
.bookmarklet-button { display: inline-flex; align-items: center; gap: .5rem; padding: .65rem .9rem; border: 2px solid var(--accent); border-radius: 6px; font-weight: 700; text-decoration: none; cursor: grab; }
.bookmarklet-button small { font-weight: 400; }
.bookmarklet-button:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.bookmarklet-icon { font-size: 1.2rem; }
.inspect-ways { margin: 1rem 0; }
.inspect-ways dt { font-weight: 700; margin-top: .6rem; }
.inspect-ways dd { margin: .1rem 0 .4rem 0; }
.live-inspect-help .bookmarklet-link { display: inline-block; padding: .4rem .6rem; border: 2px solid var(--accent); border-radius: 4px; font-weight: 600; text-decoration: none; }
.live-inspect-help .bookmarklet-link:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.screenshot-figure { margin: 1rem 0; }
.screenshot-scroll { max-height: 70vh; overflow: auto; border: 1px solid var(--rule); }
.screenshot-inner { position: relative; }
.screenshot-inner img { display: block; width: 100%; height: auto; }
.screenshot-marker { position: absolute; border: 3px solid #ffbf47; box-shadow: 0 0 0 2px #000, inset 0 0 0 2px #000; pointer-events: none; }
.screenshot-marker-label { position: absolute; top: -1.6rem; left: -3px; background: #000; color: #fff; font-weight: 700; font-size: .8rem; padding: .05rem .35rem; border-radius: 2px; }
.screenshot-toggle { display: inline-flex; gap: .4rem; align-items: center; margin-top: .4rem; }
.screenshot-figure figcaption { font-size: .9rem; color: var(--muted); margin-top: .4rem; }
.detail-lead { border-left: 4px solid var(--accent); padding: .4rem 0 .4rem .75rem; margin-bottom: .75rem; }
.detail-lead p { margin: 0 0 .4rem; }
.detail-actions { display: flex; flex-wrap: wrap; gap: .4rem .8rem; align-items: center; }
.detail-actions a, .detail-actions button { font: inherit; }
.manual-validation-block { margin-top: 1rem; border-top: 1px solid var(--rule); padding-top: .75rem; }
.manual-validation-block ul { margin: .4rem 0; }
.manual-review-fields { display: flex; flex-wrap: wrap; gap: .6rem; margin: .8rem 0; padding: .6rem; border: 1px solid var(--rule); }
.manual-review-fields label { display: flex; flex-direction: column; gap: .2rem; font-size: .9rem; }
.manual-review-fields input, .manual-review-fields select { font: inherit; padding: .3rem; }
@media (max-width: 40rem) { .explorer-field { min-width: 100%; } }
`;

// ---------------------------------------------------------------------------
// Finding Explorer
// ---------------------------------------------------------------------------

const EXPLORER_ROW_LIMIT = 200;

/**
 * The page reuses finding-filter.js in the browser, so the filter logic has
 * exactly one implementation (unit-tested in Node, stringified here).
 */
function explorerScript({ bugsJson, reportHref, labels }) {
  const filterSource = [findingRegionKey, findingRegionLabel, findingWidgetKey, findingWidgetLabel, findingComponentKey, findingComponentLabel, findingImpactKeys, findingArrmRoles, filterFindings]
    .map((fn) => fn.toString())
    .join('\n');
  const reproductionSource = [isReplayableSelector, reproductionPlan, executeReproduction, playwrightTestFor]
    .map((fn) => fn.toString())
    .join('\n');
  const manualSource = [manualValidationFor, manualReviewRecord]
    .map((fn) => fn.toString())
    .join('\n');
  const mcpSource = mcpInvestigationPrompt.toString();
  const screenshotSource = markerGeometry.toString();
  const liveInspectSource = [inspectCodeFor, inspectUrlFor, inspectUnavailableReason, inspectUnavailableText].map((fn) => fn.toString()).join('\n');
  return `<script>
(function () {
  'use strict';
  var LABELS = ${JSON.stringify(labels)};
  var MANUAL_REVIEW_STATUSES = ${JSON.stringify(MANUAL_REVIEW_STATUSES)};
  var REPRODUCTION_EXIT_CODES = ${JSON.stringify(REPRODUCTION_EXIT_CODES)};
  ${filterSource}
  ${reproductionSource}
  ${manualSource}
  ${mcpSource}
  ${screenshotSource}
  ${liveInspectSource}
  var BUGS_JSON = ${JSON.stringify(bugsJson)};
  var REPORT_HREF = ${JSON.stringify(reportHref)};
  var form = document.getElementById('explorer-filters');
  var results = document.getElementById('explorer-results');
  var status = document.getElementById('explorer-status');
  var detail = document.getElementById('explorer-detail');
  var detailTitle = document.getElementById('explorer-detail-title');
  var detailBody = document.getElementById('explorer-detail-body');
  var closeButton = document.getElementById('explorer-close');
  var clearButton = document.getElementById('explorer-clear');
  var staticIndex = document.getElementById('explorer-static');
  if (!form || !results || !status || !detail || !detailTitle || !detailBody) return;
  var bugs = [];
  var activeId = null;

  function text(tag, value, className) {
    var node = document.createElement(tag);
    if (value !== null && value !== undefined) node.textContent = String(value);
    if (className) node.className = className;
    return node;
  }
  function externalLink(href, value) {
    var node = document.createElement('a');
    node.href = href;
    node.textContent = String(value);
    node.rel = 'noreferrer noopener';
    return node;
  }
  function pair(label, value) {
    var row = document.createElement('div');
    row.appendChild(text('dt', label));
    var dd = document.createElement('dd');
    if (value && value.nodeType) dd.appendChild(value);
    else dd.textContent = value === null || value === undefined || value === '' ? LABELS.notCaptured : String(value);
    row.appendChild(dd);
    return row;
  }
  function fieldValue(id) {
    var node = document.getElementById(id);
    return node ? node.value : '';
  }
  function readState() {
    return {
      region: fieldValue('explorer-region'),
      impact: fieldValue('explorer-impact'),
      arrmRole: fieldValue('explorer-arrm-role'),
      widget: fieldValue('explorer-widget'),
      component: fieldValue('explorer-component'),
      engine: fieldValue('explorer-engine'),
      severity: fieldValue('explorer-severity'),
      query: fieldValue('explorer-query'),
    };
  }
  function regionPath(bug) {
    var context = bug.semantic_context;
    if (!context) return LABELS.evidenceUnavailable;
    var parts = (context.region_ancestry || []).map(function (entry) {
      return entry.name ? entry.role + ' "' + entry.name + '"' : entry.role;
    });
    if (context.widget) parts.push((context.widget.role || '') + (context.widget.name ? ' "' + context.widget.name + '"' : ''));
    return parts.length ? parts.join(' > ') : findingRegionLabel(bug);
  }
  function downloadReproduction(bug) {
    var plan = reproductionPlan(bug);
    if (plan.status === 'unavailable') return;
    var code = playwrightTestFor(plan, { generatedAt: new Date().toISOString() });
    var blob = new Blob([code], { type: 'text/javascript' });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = (plan.instance_id || 'finding') + '.spec.mjs';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }
  function downloadReview(bug) {
    var record = manualReviewRecord(bug, {
      generatedAt: new Date().toISOString(),
      review: {
        status: fieldValue('manual-review-status') || 'not_reviewed',
        reviewer: fieldValue('manual-reviewer'),
        browser: fieldValue('manual-browser'),
        assistive_technology: fieldValue('manual-at'),
        viewport: fieldValue('manual-viewport'),
      },
    });
    var blob = new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = (record.finding.instance_id || 'finding') + '.manual-review.json';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }
  function manualSection(bug) {
    var guidance = manualValidationFor(bug);
    var section = document.createElement('section');
    section.className = 'manual-validation-block';
    section.id = 'explorer-manual';
    section.appendChild(text('h4', LABELS.manualValidation));
    section.appendChild(text('p', LABELS.manualAutomated, 'bug-meta'));
    section.appendChild(text('p', LABELS.notReviewed, 'bug-meta'));
    var prompts = document.createElement('ul');
    guidance.prompts.forEach(function (prompt) { prompts.appendChild(text('li', prompt)); });
    section.appendChild(prompts);
    section.appendChild(text('p', guidance.environment_note, 'bug-meta'));
    if (guidance.false_positive_check) section.appendChild(text('p', guidance.false_positive_check, 'bug-meta'));

    var fieldset = document.createElement('fieldset');
    fieldset.className = 'manual-review-fields';
    var legend = document.createElement('legend');
    legend.textContent = LABELS.reviewFields;
    fieldset.appendChild(legend);
    function addField(id, labelText, type) {
      var label = document.createElement('label');
      label.setAttribute('for', id);
      label.textContent = labelText;
      var input = document.createElement('input');
      input.type = type || 'text';
      input.id = id;
      input.name = id;
      label.appendChild(input);
      fieldset.appendChild(label);
    }
    addField('manual-reviewer', LABELS.reviewer);
    addField('manual-browser', LABELS.reviewBrowser);
    addField('manual-at', LABELS.reviewAt);
    addField('manual-viewport', LABELS.reviewViewport);
    var statusLabel = document.createElement('label');
    statusLabel.setAttribute('for', 'manual-review-status');
    statusLabel.textContent = LABELS.reviewStatus;
    var select = document.createElement('select');
    select.id = 'manual-review-status';
    select.name = 'manual-review-status';
    MANUAL_REVIEW_STATUSES.forEach(function (status) {
      var option = document.createElement('option');
      option.value = status;
      option.textContent = (LABELS.reviewStatuses && LABELS.reviewStatuses[status]) || status;
      select.appendChild(option);
    });
    statusLabel.appendChild(select);
    fieldset.appendChild(statusLabel);
    section.appendChild(fieldset);
    section.appendChild(text('p', LABELS.reviewFieldsNote, 'bug-meta'));

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'triage-btn';
    button.id = 'explorer-download-review';
    button.textContent = LABELS.downloadReview;
    button.addEventListener('click', function () { downloadReview(bug); });
    section.appendChild(button);
    return section;
  }
  function screenshotSection(bug) {
    var shot = bug.screenshot;
    if (!shot || shot.available !== true || !shot.file) return null;
    var figure = document.createElement('figure');
    figure.className = 'screenshot-figure';
    figure.id = 'explorer-screenshot';
    var scroll = document.createElement('div');
    scroll.className = 'screenshot-scroll';
    var inner = document.createElement('div');
    inner.className = 'screenshot-inner';
    var img = document.createElement('img');
    img.src = shot.file;
    img.alt = LABELS.screenshotAlt + (bug.selector ? ' (' + bug.selector + ')' : '');
    img.loading = 'lazy';
    inner.appendChild(img);
    var geom = markerGeometry(bug.element && bug.element.rect_page, shot);
    if (geom && geom.visible) {
      var marker = document.createElement('span');
      marker.className = 'screenshot-marker';
      marker.id = 'explorer-marker';
      marker.style.left = geom.left + '%';
      marker.style.top = geom.top + '%';
      marker.style.width = geom.width + '%';
      marker.style.height = geom.height + '%';
      marker.setAttribute('role', 'img');
      marker.setAttribute('aria-label', LABELS.markerLabel);
      marker.appendChild(text('span', '1', 'screenshot-marker-label'));
      inner.appendChild(marker);
    }
    scroll.appendChild(inner);
    figure.appendChild(scroll);
    var caption = document.createElement('figcaption');
    caption.textContent = LABELS.historical + (shot.full_page ? '' : ' ' + LABELS.viewportOnly);
    figure.appendChild(caption);
    if (geom && !geom.visible) figure.appendChild(text('p', LABELS.markerOutside, 'bug-meta'));
    if (geom && geom.visible) {
      var label = document.createElement('label');
      label.className = 'screenshot-toggle';
      var checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.id = 'explorer-hide-annotations';
      checkbox.addEventListener('change', function () {
        marker.hidden = checkbox.checked;
      });
      label.appendChild(checkbox);
      label.appendChild(document.createTextNode(' ' + LABELS.hideAnnotations));
      figure.appendChild(label);
    }
    return figure;
  }
  function reproductionRow(bug) {
    var row = document.createElement('div');
    row.appendChild(text('dt', LABELS.reproduction));
    var dd = document.createElement('dd');
    var plan = reproductionPlan(bug);
    if (plan.status === 'unavailable') {
      dd.textContent = LABELS.unavailable + ': ' + (LABELS.reproReasons[plan.reason] || plan.reason);
      row.appendChild(dd);
      return row;
    }
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'triage-btn';
    button.id = 'explorer-download-test';
    button.textContent = LABELS.downloadTest;
    button.addEventListener('click', function () { downloadReproduction(bug); });
    dd.appendChild(button);
    dd.appendChild(text('span', LABELS.testReady, 'bug-meta'));
    row.appendChild(dd);
    return row;
  }
  function componentText(bug) {
    var scope = bug.component_scope;
    if (scope && scope.component_id) {
      return (scope.component_label || scope.component_id) + ' · ' + LABELS.configured + ' · ' + LABELS.implementation + ': ' + (scope.implementation || scope.component_id) + ' · ' + LABELS.ownership;
    }
    var widget = bug.semantic_context && bug.semantic_context.widget;
    if (widget && widget.role) return widget.role + ' · ' + LABELS.candidate + ' · ' + LABELS.ownership;
    return LABELS.unattributed;
  }
  function closeDetail() {
    if (!activeId) return;
    var previous = activeId;
    detail.hidden = true;
    detailBody.textContent = '';
    activeId = null;
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    var back = results.querySelector('a[data-id="' + previous + '"]');
    if (back) back.focus();
  }
  function select(id, updateHash) {
    var bug = null;
    for (var i = 0; i < bugs.length; i++) if (bugs[i].instance_id === id) { bug = bugs[i]; break; }
    if (!bug) return;
    activeId = id;
    detailBody.textContent = '';
    detailTitle.textContent = (bug.summary || bug.rule_label || bug.rule_id) + ' — ' + id;
    var lead = document.createElement('div');
    lead.className = 'detail-lead';
    var leadText = document.createElement('p');
    leadText.appendChild(text('strong', LABELS.automatedFinding + ' '));
    leadText.appendChild(document.createTextNode(
      (bug.severity || '') + ' · ' +
      (bug.wcag_sc ? 'WCAG ' + bug.wcag_sc + ' · ' : '') +
      ((bug.frequency && bug.frequency.pages_affected) || 0) + ' page(s) · ' +
      regionPath(bug)
    ));
    lead.appendChild(leadText);
    var actions = document.createElement('div');
    actions.className = 'detail-actions';
    var inspect = inspectUrlFor(bug);
    var inspectReason = inspectUnavailableReason(bug);
    var mcpPrompt = mcpInvestigationPrompt(bug);
    if (inspect) {
      var inspectLink = document.createElement('a');
      inspectLink.id = 'explorer-highlight';
      inspectLink.className = 'inspect-open';
      inspectLink.href = inspect;
      inspectLink.target = '_blank';
      inspectLink.rel = 'noopener';
      inspectLink.textContent = LABELS.highlightOnSite;
      actions.appendChild(inspectLink);
      var inspectCode = inspectCodeFor(bug);
      if (inspectCode) {
        var copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'inspect-copy';
        copy.id = 'explorer-inspect-code';
        copy.setAttribute('data-inspect-code', inspectCode);
        copy.textContent = LABELS.copyInspectCode;
        actions.appendChild(copy);
      }
    } else if (inspectReason) {
      var unavailable = document.createElement('a');
      unavailable.href = '#live-inspect-help';
      unavailable.textContent = LABELS.highlightUnavailable + ' ' + LABELS.aboutLiveInspection;
      actions.appendChild(unavailable);
    }
    if (mcpPrompt) {
      var mcpButton = document.createElement('button');
      mcpButton.type = 'button';
      mcpButton.className = 'mcp-copy';
      mcpButton.setAttribute('data-mcp-prompt', mcpPrompt);
      mcpButton.textContent = LABELS.copyMcpPrompt;
      var chromium = /Chrome|Chromium|Edg/.test(navigator.userAgent) && !/Firefox|OPR/.test(navigator.userAgent);
      mcpButton.hidden = !chromium;
      actions.appendChild(mcpButton);
    }
    if (bug.screenshot?.available) {
      var shotLink = document.createElement('a');
      shotLink.href = '#explorer-screenshot';
      shotLink.textContent = LABELS.viewScreenshot;
      actions.appendChild(shotLink);
    }
    if (reproductionPlan(bug).status !== 'unavailable') {
      var testButton = document.createElement('button');
      testButton.type = 'button';
      testButton.textContent = LABELS.downloadTest;
      testButton.addEventListener('click', function () { downloadReproduction(bug); });
      actions.appendChild(testButton);
    }
    var manualLink = document.createElement('a');
    manualLink.href = '#explorer-manual';
    manualLink.textContent = LABELS.manualValidation;
    actions.appendChild(manualLink);
    if (bug.instance_id) {
      actions.appendChild(externalLink(REPORT_HREF + '#' + encodeURIComponent(bug.instance_id), LABELS.fullReport));
    }
    lead.appendChild(actions);
    detailBody.appendChild(lead);
    var list = document.createElement('dl');
    list.appendChild(pair(LABELS.rule, bug.rule_id + (bug.rule_label ? ' — ' + bug.rule_label : '')));
    list.appendChild(pair(LABELS.engine, bug.engine_key));
    if (bug.occurrence_id) {
      list.appendChild(pair(LABELS.occurrence, bug.occurrence_id + (bug.observation_id ? ' · ' + bug.observation_id : '') + ' · ' + (bug.occurrence_selection || LABELS.unavailable)));
    }
    if (bug.finding_ref) list.appendChild(pair(LABELS.stableReference, bug.finding_ref));
    if (bug.observation) {
      var observed = [];
      if (bug.observation.scanned_at) observed.push(bug.observation.scanned_at);
      if (bug.observation.engine_key) observed.push(bug.observation.engine_key + (bug.observation.engine_version ? ' ' + bug.observation.engine_version : ''));
      if (bug.observation.consent_state) observed.push(bug.observation.consent_state);
      list.appendChild(pair(LABELS.observed, observed.join(' · ')));
    }
    list.appendChild(pair(LABELS.severity, bug.severity));
    list.appendChild(pair(LABELS.wcag, bug.wcag_sc ? bug.wcag_sc + (bug.wcag_name ? ' — ' + bug.wcag_name : '') + (bug.wcag_level ? ' (' + LABELS.level + ' ' + bug.wcag_level + ')' : '') : ''));
    var frequency = bug.frequency || {};
    list.appendChild(pair(LABELS.pages, (frequency.pages_affected || 0) + ' / ' + (frequency.total_pages_scanned || 0)));
    if (bug.url) list.appendChild(pair(LABELS.url, externalLink(bug.url, bug.url)));
    if (bug.selector) list.appendChild(pair(LABELS.selector, text('code', bug.selector)));
    var element = bug.element;
    if (element && element.available) {
      var parts = ['<' + element.tag + '>'];
      if (element.role) parts.push('role=' + element.role);
      if (element.name) parts.push('name="' + element.name + '"');
      parts.push((element.selector_matches === null || element.selector_matches === undefined ? '?' : element.selector_matches) + ' ' + LABELS.matches);
      parts.push(element.visible ? LABELS.visible : LABELS.hidden);
      if (element.shadow) parts.push(LABELS.shadow);
      if (element.iframe) parts.push(LABELS.iframe);
      list.appendChild(pair(LABELS.element, parts.join(' · ')));
    } else {
      list.appendChild(pair(LABELS.element, LABELS.noEvidence));
    }
    list.appendChild(pair(LABELS.region, regionPath(bug)));
    if (bug.semantic_context && bug.semantic_context.widget) {
      list.appendChild(pair(LABELS.widget, bug.semantic_context.widget.role + (bug.semantic_context.widget.name ? ' "' + bug.semantic_context.widget.name + '"' : '')));
    }
    list.appendChild(pair(LABELS.component, componentText(bug)));
    var evidence = bug.evidence;
    if (evidence) {
      var ev = [evidence.element_identity === 'captured' ? LABELS.captured : LABELS.evidenceUnavailable];
      if (evidence.examples_captured !== undefined) ev.push(evidence.examples_captured + ' / ' + evidence.example_limit + ' ' + LABELS.examples);
      ev.push(evidence.examples_truncated ? LABELS.truncated : LABELS.complete);
      list.appendChild(pair(LABELS.evidence, ev.join(' · ')));
    }
    var context = bug.browser_context;
    if (context) {
      var ctx = [];
      if (context.viewport) ctx.push(context.viewport.width + '×' + context.viewport.height);
      if (context.color_scheme) ctx.push(context.color_scheme);
      if (context.forced_colors) ctx.push(context.forced_colors);
      if (context.reduced_motion) ctx.push(context.reduced_motion);
      if (context.locale) ctx.push(context.locale);
      if (context.final_url) ctx.push(context.final_url);
      list.appendChild(pair(LABELS.browser, ctx.join(' · ')));
    }
    list.appendChild(pair(LABELS.interaction, LABELS.notCaptured));
    list.appendChild(pair(LABELS.screenshot, bug.screenshot?.available ? LABELS.captured : (bug.screenshot?.reason || LABELS.noScreenshot)));
    list.appendChild(reproductionRow(bug));
    detailBody.appendChild(list);
    var shotFigure = screenshotSection(bug);
    if (shotFigure) detailBody.appendChild(shotFigure);
    if (Array.isArray(bug.steps_to_reproduce) && bug.steps_to_reproduce.length) {
      detailBody.appendChild(text('h4', LABELS.steps));
      var steps = document.createElement('ol');
      bug.steps_to_reproduce.forEach(function (step) { steps.appendChild(text('li', step)); });
      detailBody.appendChild(steps);
    }
    if (Array.isArray(bug.examples) && bug.examples.length) {
      detailBody.appendChild(text('h4', LABELS.examples));
      bug.examples.forEach(function (example) {
        if (example.selector) detailBody.appendChild(text('p', example.selector, 'bug-meta'));
        if (example.html_snippet) {
          var pre = document.createElement('pre');
          var code = document.createElement('code');
          code.textContent = example.html_snippet;
          pre.appendChild(code);
          detailBody.appendChild(pre);
        }
      });
    }
    if (bug.impact && bug.impact.summary) {
      detailBody.appendChild(text('h4', LABELS.impact));
      detailBody.appendChild(text('p', bug.impact.summary));
    }
    detailBody.appendChild(manualSection(bug));
    detailBody.appendChild(text('p', '')).appendChild(externalLink(REPORT_HREF + '#' + bug.instance_id, LABELS.fullReport));
    detail.hidden = false;
    if (updateHash) history.replaceState(null, '', '#' + bug.instance_id);
    detailTitle.setAttribute('tabindex', '-1');
    detailTitle.focus();
  }
  function apply() {
    var filtered = filterFindings(bugs, readState());
    status.textContent = LABELS.showing.replace('@shown', filtered.length).replace('@total', bugs.length);
    results.textContent = '';
    filtered.forEach(function (bug) {
      var li = document.createElement('li');
      var anchor = document.createElement('a');
      anchor.href = '#' + bug.instance_id;
      anchor.setAttribute('data-id', bug.instance_id);
      anchor.appendChild(text('span', bug.severity, 'sev-badge sev-' + String(bug.severity).toLowerCase()));
      anchor.appendChild(document.createTextNode(' '));
      anchor.appendChild(text('span', bug.rule_id, 'rule-badge'));
      anchor.appendChild(document.createTextNode(' ' + (bug.summary || bug.rule_label || '')));
      var meta = findingRegionLabel(bug) + ' · ' + findingWidgetLabel(bug);
      if (findingComponentKey(bug)) meta += ' · ' + findingComponentLabel(bug);
      anchor.appendChild(text('span', meta, 'bug-meta'));
      li.appendChild(anchor);
      results.appendChild(li);
    });
    if (!filtered.length) results.appendChild(text('li', LABELS.none, 'meta'));
  }
  form.hidden = false;
  form.addEventListener('submit', function (event) { event.preventDefault(); apply(); });
  // The input event covers selects and text fields. A separate change listener
  // would also fire when focus leaves the search box — rebuilding the list and
  // dropping focus just after a result was focused for keyboard activation.
  form.addEventListener('input', apply);
  if (clearButton) clearButton.addEventListener('click', function () { form.reset(); apply(); });
  if (closeButton) closeButton.addEventListener('click', closeDetail);
  results.addEventListener('click', function (event) {
    var anchor = event.target.closest ? event.target.closest('a[data-id]') : null;
    if (!anchor) return;
    event.preventDefault();
    select(anchor.getAttribute('data-id'), true);
  });
  window.addEventListener('hashchange', function () {
    var id = decodeURIComponent(location.hash.slice(1));
    if (id) select(id, false);
    else closeDetail();
  });
  fetch(BUGS_JSON, { credentials: 'same-origin' }).then(function (response) {
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }).then(function (data) {
    bugs = Array.isArray(data.reports) ? data.reports : [];
    if (staticIndex) staticIndex.hidden = true;
    apply();
    var id = decodeURIComponent(location.hash.slice(1));
    if (id) {
      if (!filterFindings(bugs, readState()).some(function (bug) { return bug.instance_id === id; })) {
        form.reset();
        apply();
      }
      select(id, false);
    }
  }).catch(function () {
    status.textContent = LABELS.loadError;
    if (staticIndex) staticIndex.hidden = false;
  });
})();
</script>`;
}

/**
 * Finding Explorer: a lightweight inspection surface over the sanitized
 * bugs.json every report already publishes. The static page (no JavaScript)
 * lists every finding with its region and component and links to the full
 * report; with JavaScript it adds filters and a detail panel. It never
 * duplicates the canonical report: full finding detail stays on the
 * Accessibility page, and every row links back to its anchor there.
 */
export function renderExplorerPage(target, summary, bugs, { bugsJson = 'bugs.json' } = {}) {
  const rows = (bugs ?? []).slice(0, EXPLORER_ROW_LIMIT).map((bug) => {
    const href = pageHref('accessibility', bug.instance_id);
    return `<tr id="${esc(bug.instance_id)}"><th scope="row"><a href="${esc(href)}">${esc(bug.summary || bug.rule_label || bug.rule_id)}</a></th><td><span class="sev-badge">${esc(t(bug.severity))}</span></td><td>${esc(bug.engine_key === 'axe-core' ? 'axe' : bug.engine_key)}</td><td>${esc(findingRegionLabel(bug))}</td><td>${esc(findingWidgetLabel(bug))}</td><td>${esc(findingComponentLabel(bug))}</td><td class="num">${nf(bug.frequency?.pages_affected ?? 0)}</td></tr>`;
  }).join('');
  const regionRows = (summary.regions?.regions ?? []).map((region) =>
    `<tr><th scope="row">${esc(region.label)}</th><td class="num">${nf(region.findings)}</td><td class="num">${nf(region.pages_affected_sum)}</td></tr>`).join('');
  const widgetRows = (summary.widgetGroups?.groups ?? []).map((group) =>
    `<tr><th scope="row">${esc(group.label)}</th><td class="num">${nf(group.findings)}</td><td class="num">${nf(group.pages_affected_sum)}</td><td>${esc((group.components ?? []).map((component) => component.id).join(', ') || '—')}</td></tr>`).join('');
  const componentRows = (summary.componentGroups?.groups ?? []).map((group) =>
    `<tr><th scope="row">${esc(group.label)}</th><td class="num">${nf(group.findings)}</td><td class="num">${nf(group.verified_findings ?? 0)}</td><td class="num">${nf(group.inspection_evidence?.locator ?? 0)}</td><td class="num">${nf(group.pages_affected_sum)}</td></tr>`).join('');
  const options = (items) => items.map((item) =>
    `<option value="${esc(item.key)}">${esc(item.label)}${item.count ? ` (${nf(item.count)})` : ''}</option>`).join('');
  const regionOptions = options((summary.regions?.regions ?? []).map((region) => ({ key: region.key, label: region.label, count: region.findings })));
  const impactOptions = options(filterOptions(bugs ?? []).impacts);
  const arrmRoleOptions = options(filterOptions(bugs ?? []).arrmRoles);
  const widgetOptions = options((summary.widgetGroups?.groups ?? []).map((group) => ({
    key: `widget:${group.widget}`,
    label: group.label,
    count: group.findings,
  })));
  const componentOptions = options((summary.componentGroups?.groups ?? []).map((group) => ({
    key: `component:${group.implementation}`,
    label: group.label,
    count: group.findings,
  })));
  const engines = [...new Set((bugs ?? []).map((bug) => bug.engine_key))].sort();
  const severities = ['Critical', 'Serious', 'Moderate', 'Minor'].filter((severity) => (bugs ?? []).some((bug) => bug.severity === severity));

  const labels = {
    showing: t('Showing @shown of @total finding(s).'),
    none: t('No findings match these filters.'),
    loadError: t('The finding data could not be loaded. The static list below remains available.'),
    rule: t('Rule'),
    engine: t('Engine'),
    severity: t('Severity'),
    wcag: t('WCAG'),
    level: t('Level'),
    pages: t('Pages affected'),
    url: t('Affected URL'),
    selector: t('Selector'),
    element: t('Element'),
    region: t('Region'),
    impactGroup: t('Estimated impact group'),
    allImpactGroups: t('All estimated impact groups'),
    widget: t('Widget'),
    widgetType: t('Widget type'),
    allWidgets: t('All widgets'),
    component: t('Component'),
    evidence: t('Evidence'),
    browser: t('Browser context'),
    interaction: t('Interaction state'),
    reproduction: t('Reproduction'),
    steps: t('Steps to reproduce'),
    examples: t('Stored examples'),
    impact: t('Impact'),
    fullReport: t('Open the full report'),
    noEvidence: t('No element evidence was captured for this finding.'),
    notCaptured: t('Not captured'),
    evidenceUnavailable: t('unavailable'),
    matches: t('match(es)'),
    visible: t('visible'),
    hidden: t('not visible'),
    shadow: t('inside a shadow root'),
    iframe: t('inside an iframe'),
    truncated: t('sample truncated'),
    complete: t('all examples stored'),
    configured: t('configured'),
    candidate: t('candidate'),
    implementation: t('implementation'),
    ownership: t('ownership not established'),
    unattributed: t('unattributed'),
    captured: t('captured'),
    highlightOnSite: t('Highlight on site'),
    highlightUnavailable: t('Live highlighting is unavailable.'),
    aboutLiveInspection: t('About live inspection'),
    highlightHint: t('Requires the VITAL Inspect bookmarklet; the panel scrolls to the element and reports when it is hidden in the current page state.'),
    copyInspectCode: t('Copy inspection code'),
    screenshot: t('Screenshot'),
    screenshotAlt: t('Screenshot of the affected page'),
    historical: t('Screenshot captured during the scan. The current website may differ.'),
    viewportOnly: t('This is a viewport capture; the element may be outside it.'),
    markerOutside: t('The affected element is outside this screenshot.'),
    markerLabel: t('Highlighted affected element'),
    hideAnnotations: t('Hide annotations'),
    noScreenshot: t('No screenshot was captured for this page.'),
    occurrence: t('Evidence occurrence'),
    observation: t('Scan observation'),
    stableReference: t('Stable reference'),
    observed: t('Observed'),
    manualValidation: t('Manual validation'),
    automatedFinding: t('Automated finding.'),
    copyMcpPrompt: t('Copy Playwright MCP prompt'),
    viewScreenshot: t('View historical screenshot'),
    startHere: t('Start here'),
    notReviewed: t('Not reviewed. These prompts are specific to this finding; recording an answer does not establish conformance.'),
    manualAutomated: t('This is automated evidence, not a confirmed failure. Test the task with a keyboard and, where relevant, a screen reader before recording an outcome.'),
    reviewFields: t('Reviewer and testing environment'),
    reviewer: t('Reviewer name'),
    reviewStatus: t('Review status'),
    reviewBrowser: t('Browser and version'),
    reviewAt: t('Assistive technology'),
    reviewViewport: t('Viewport or zoom'),
    reviewFieldsNote: t('These values are written only into the downloaded JSON record. VITAL does not store them or submit them anywhere.'),
    reviewStatuses: {
      not_reviewed: t('Not reviewed'),
      in_progress: t('In progress'),
      confirmed: t('Confirmed'),
      not_reproduced: t('Not reproduced'),
      false_positive: t('False positive'),
      needs_investigation: t('Needs investigation'),
    },
    downloadReview: t('Download manual review record'),
    reviewNotSaved: t('Not saved by VITAL; fill it in and share it through your own process.'),
    downloadTest: t('Download Playwright test'),
    testReady: t('Generated on demand; it is not run automatically.'),
    reproReasons: {
      'element-evidence-unavailable': t('no element evidence was captured'),
      'element-not-found-at-scan': t('the element was not found when the page was scanned'),
      'selector-not-replayable': t('the recorded selector cannot be replayed'),
      'url-redacted-for-publication': t('the published URL is redacted'),
      'only-axe-core-findings-can-be-replayed': t('only axe-core findings can be replayed'),
    },
  };
  const script = explorerScript({ bugsJson, reportHref: pageHref('accessibility'), labels });

  const body = `
<h1>${esc(target.domain)}: ${t('Findings explorer')} — ${t('week @week', { '@week': esc(summary.week) })}</h1>
${subnav('explorer')}
${evidenceCoverageSection(summary)}
${falsePositiveHelp()}
<p class="meta">${t('Inspect the week\'s findings by region, widget type and component. This view reads the same sanitized evidence as the <a href="@report">Accessibility report</a>; the full finding detail stays there and every row links back to it.', { '@report': esc(pageHref('accessibility')) })}</p>
${liveInspectHelp()}
<section aria-labelledby="h-explorer-find">
<h2 id="h-explorer-find">${t('Find and inspect a finding')}</h2>
<p class="meta">${t('The filters and detail panel need JavaScript. Without it, the complete static index below remains available and links to each finding\'s full report.')}</p>
<form id="explorer-filters" class="explorer-filters" hidden>
  <div class="explorer-field"><label for="explorer-region">${t('Region')}</label><select id="explorer-region"><option value="">${t('All regions')}</option>${regionOptions}</select></div>
  <div class="explorer-field"><label for="explorer-impact">${t('Estimated impact group')}</label><select id="explorer-impact"><option value="">${t('All estimated impact groups')}</option>${impactOptions}</select></div>
  <div class="explorer-field"><label for="explorer-arrm-role">${t('ARRM role')}</label><select id="explorer-arrm-role"><option value="">${t('All ARRM roles')}</option>${arrmRoleOptions}</select></div>
  <p class="meta">${t('Impact groups are estimated from the WCAG-to-population mapping, not counts of people affected. Filtering is sample-based.')}</p>
  <div class="explorer-field"><label for="explorer-widget">${t('Widget type')}</label><select id="explorer-widget"><option value="">${t('All widgets')}</option>${widgetOptions}</select></div>
  <div class="explorer-field"><label for="explorer-component">${t('Component')}</label><select id="explorer-component"><option value="">${t('All components')}</option>${componentOptions}</select></div>
  <div class="explorer-field"><label for="explorer-engine">${t('Engine')}</label><select id="explorer-engine"><option value="">${t('All engines')}</option>${options(engines.map((engine) => ({ key: engine, label: engine === 'axe-core' ? 'axe' : engine })))}</select></div>
  <div class="explorer-field"><label for="explorer-severity">${t('Severity')}</label><select id="explorer-severity"><option value="">${t('All severities')}</option>${options(severities.map((severity) => ({ key: severity, label: t(severity) })))}</select></div>
  <div class="explorer-field"><label for="explorer-query">${t('Search')}</label><input id="explorer-query" type="search" autocomplete="off"></div>
  <button type="button" id="explorer-clear" class="triage-btn">${t('Clear filters')}</button>
</form>
<p id="explorer-status" role="status" aria-live="polite" class="meta"></p>
<ul id="explorer-results" class="explorer-results"></ul>
<section id="explorer-detail" class="explorer-detail" aria-labelledby="explorer-detail-title" tabindex="-1" hidden>
  <h3 id="explorer-detail-title"></h3>
  <p><button type="button" id="explorer-close" class="triage-btn">${t('Close details')}</button></p>
  <div id="explorer-detail-body"></div>
</section>
</section>
<section id="explorer-static" aria-labelledby="h-explorer-static">
<h2 id="h-explorer-static">${t('All findings this week')}</h2>
<p class="meta">${t('Static index (no JavaScript needed). Every finding is placed by its first stored example, a sample; pages are the finding\'s affected-page count.')}${(bugs?.length ?? 0) > EXPLORER_ROW_LIMIT ? ` ${t('Showing the first @shown of @total; the CSV and JSON downloads on the Accessibility report have the complete list.', { '@shown': nf(EXPLORER_ROW_LIMIT), '@total': nf(bugs.length) })}` : ''}</p>
<div class="table-scroll" tabindex="0" role="region" aria-label="${esc(t('Findings table'))}">
<table>
<caption class="visually-hidden">${t('Findings with region, widget and component attribution')}</caption>
<thead><tr><th scope="col">${t('Finding')}</th><th scope="col">${t('Severity')}</th><th scope="col">${t('Engine')}</th><th scope="col">${t('Region')}</th><th scope="col">${t('Widget type')}</th><th scope="col">${t('Component')}</th><th scope="col" class="num">${t('Pages affected')}</th></tr></thead>
<tbody>${rows || `<tr><td colspan="7">${t('No accessibility findings this week.')}</td></tr>`}</tbody>
</table>
</div>
</section>
${summary.regions?.regions?.length ? `<section aria-labelledby="h-explorer-regions">
<h2 id="h-explorer-regions">${t('By region')}</h2>
<div class="table-scroll" tabindex="0" role="region" aria-label="${esc(t('Region table'))}">
<table><caption class="visually-hidden">${t('Findings by landmark region')}</caption>
<thead><tr><th scope="col">${t('Region')}</th><th scope="col" class="num">${t('Findings')}</th><th scope="col" class="num">${t('Pages (sum)')}</th></tr></thead>
<tbody>${regionRows}</tbody></table>
</div>
</section>` : ''}
${summary.widgetGroups?.groups?.length ? `<section aria-labelledby="h-explorer-widgets">
<h2 id="h-explorer-widgets">${t('By widget type')}</h2>
<div class="table-scroll" tabindex="0" role="region" aria-label="${esc(t('Widget table'))}">
<table><caption class="visually-hidden">${t('Findings by structural widget type')}</caption>
<thead><tr><th scope="col">${t('Widget type')}</th><th scope="col" class="num">${t('Findings')}</th><th scope="col" class="num">${t('Pages (sum)')}</th><th scope="col">${t('Components')}</th></tr></thead>
<tbody>${widgetRows}</tbody></table>
</div>
</section>` : ''}
${summary.componentGroups?.groups?.length ? `<section aria-labelledby="h-explorer-components">
<h2 id="h-explorer-components">${t('By component')}</h2>
<div class="table-scroll" tabindex="0" role="region" aria-label="${esc(t('Component table'))}">
<table><caption class="visually-hidden">${t('Findings by configured shared component')}</caption>
<thead><tr><th scope="col">${t('Component')}</th><th scope="col" class="num">${t('Findings')}</th><th scope="col" class="num">${t('Verified findings')}</th><th scope="col" class="num">${t('With locator')}</th><th scope="col" class="num">${t('Pages (sum)')}</th></tr></thead>
<tbody>${componentRows}</tbody></table>
</div>
</section>` : ''}
<p class="meta">${t('Playwright tests are generated on demand from recorded evidence; screenshots and manual review records are not available yet. See the finding evidence roadmap in the repository.')}</p>`;

  return layout({
    title: `${target.domain} Findings explorer ${summary.week} | vital-scans`,
    page: 'explorer',
    breadcrumb: `<li><a href="../../../index.html">${esc(t('All domains'))}</a></li><li><a href="index${localeSuffix()}.html">${esc(target.domain)} ${esc(summary.week)}</a></li><li aria-current="page">${t('Findings explorer')}</li>`,
    body,
    depth: 3,
    extraScript: script + inspectCopyScript(),
    apiFinding: { key: target.key, week: summary.week },
    target,
  });
}
