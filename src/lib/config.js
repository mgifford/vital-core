import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { SUPPORTED_LOCALES } from './i18n.js';
import { DEFAULT_FINDING_POLICY, mergeFindingPolicy, validateFindingPolicy } from './finding-policy.js';
import { resolveComponentSignatures } from './shared-components.js';
import { resolvePageFamilies } from './page-families.js';
import { resolveConsentHandling } from '../engines/consent-action.js';
import { resolveScreenshotConfig } from './screenshots.js';
import { resolveTargetRetention } from './retention-policy.js';
import { resolveStorageLimits } from './storage-guard.js';
import { resolveWeeklyReportCommentConfig } from './report-comment.js';
import { governmentDomain } from '../engines/security.js';

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const DESIGN_SYSTEMS = new Set(['none', 'cms-ds', 'uswds']);
export const SPELLING_DICTIONARIES = {
  'en-US': 'dictionary-en',
  'en-GB': 'dictionary-en-gb',
  'en-CA': 'dictionary-en-ca',
  'en-AU': 'dictionary-en-au',
};
export const DEFAULT_SPELLING_LOCALE = 'en-US';
const DEFAULT_DATA_REPO = 'mgifford/vital-core-data';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// Mutable state (crawl progress, scan data, the built site) can be redirected
// to a persistent volume via VITAL_DATA_ROOT. This exists for the Hugging Face
// Docker deployment, whose container filesystem is wiped on every restart —
// pointing these at a mounted persistent disk (e.g. /data) keeps the crawl
// history append-only across restarts. Unset (GitHub Actions, local) keeps
// everything in the repo root exactly as before. `config` is always read from
// the repo (it is source, not state).
const DATA_ROOT = process.env.VITAL_DATA_ROOT
  ? path.resolve(process.env.VITAL_DATA_ROOT)
  : ROOT;

export const DIRS = {
  root: ROOT,
  config: path.join(ROOT, 'config'),
  state: path.join(DATA_ROOT, 'state'),
  data: path.join(DATA_ROOT, 'data'),
  docs: path.join(DATA_ROOT, 'docs'),
};

export function loadConfig(rawYaml) {
  const raw = rawYaml ?? fs.readFileSync(path.join(DIRS.config, 'targets.yml'), 'utf8');
  const cfg = YAML.parse(raw);
  const defaults = cfg.defaults ?? {};
  const globalFindingPolicy = defaults.finding_policy ?? cfg.finding_policy ?? DEFAULT_FINDING_POLICY;
  const globalPolicyValidation = validateFindingPolicy(mergeFindingPolicy(globalFindingPolicy, {}), { scope: 'global defaults' });
  if (globalPolicyValidation.errors.length > 0) {
    throw new Error(globalPolicyValidation.errors.join('\n'));
  }
  for (const warning of globalPolicyValidation.warnings) {
    console.warn(`[config] ${warning}`);
  }
  // Per-engine weekly sampling rates live at the top level so a target
  // can override individual rates without restating the whole block
  // (ratesFor merges these defaults with target.sampling).
  const sampling = cfg.sampling ?? {};
  // Report display preference: 'co2' (default) or 'energy'.
  const sustainabilityMetric = cfg.sustainability_metric === 'energy' ? 'energy' : 'co2';
  // ParaCharts progressive enhancement is opt-in: the vendored runtime is
  // 2.8 MB and currently fails on every chart vital-core draws (see
  // FEATURES.md), so by default pages ship only the static SVG + data table.
  const interactiveCharts = cfg.interactive_charts ?? false;
  if (typeof interactiveCharts !== 'boolean') throw new Error('interactive_charts must be true or false.');
  // Localization: which languages each report is rendered in, and which one
  // gets the canonical (unsuffixed) file paths. Global default here; per-target
  // `languages` / `default_language` keys override.
  const globalLangs = resolveLanguages(cfg.languages, cfg.default_language, 'global config');
  // Whether the visible header language switcher is shown. The ?lang= /
  // localStorage runtime selection and per-language builds are independent of
  // this, so languages can be reachable by URL with no visible UI change.
  const globalShowSwitcher = cfg.language_switcher !== false;
  // Base URL for published reports — used for absolute links where a
  // relative path would be wrong outside the site itself (llms.txt, CSV
  // exports). Trailing slash stripped so callers can always do `${base}${path}`.
  const reportBaseUrl = (cfg.report_base_url || '').replace(/\/+$/, '');
  const dataRepo = validateDataRepo(cfg.data_repo ?? DEFAULT_DATA_REPO, 'global config');
  const storageLimits = resolveStorageLimits(cfg.storage ?? {});
  const weeklyReportComment = resolveWeeklyReportCommentConfig(cfg.weekly_report_comment, 'global config');
  const globalEvaluationReport = cfg.evaluation_report ?? defaults.evaluation_report ?? null;
  if (globalEvaluationReport != null && !EVALUATION_REPORTS.includes(globalEvaluationReport)) {
    throw new Error(`evaluation_report must be openacr, wcag-em or both (got ${JSON.stringify(globalEvaluationReport)})`);
  }
  const rawTargets = cfg.targets ?? [];
  const globalRetention = defaults.retention ?? cfg.retention ?? null;
  const targets = rawTargets.map((t) => ({ ...defaults, ...t }));
  for (const [index, t] of targets.entries()) {
    const rawTarget = rawTargets[index] ?? {};
    if (!t.domain) throw new Error('Every target needs a `domain` key.');
    t.reporting = { ...(defaults.reporting ?? {}), ...(t.reporting ?? {}) };
    const ignoreParams = t.url_ignore_params ?? [];
    if (!Array.isArray(ignoreParams) || ignoreParams.some((name) => typeof name !== 'string' || !name.trim())) {
      throw new Error(`target ${t.domain}: url_ignore_params must be a list of non-empty query parameter names`);
    }
    t.urlIgnoreParams = [...new Set(ignoreParams.map((name) => name.trim()))];
    const retention = resolveTargetRetention({
      defaultsRetention: globalRetention,
      targetRetention: rawTarget.retention ?? null,
      legacyWeeks: t.retention_weeks ?? null,
    });
    t.retentionPolicy = retention.policy;
    t.retentionSource = retention.source;
    t.retentionWarnings = retention.warnings;
    for (const warning of retention.warnings) console.warn(`[config] ${t.domain}: ${warning}`);
    t.key = domainKey(t.domain);
    const langs = resolveLanguages(t.languages, t.default_language, `target ${t.domain}`, globalLangs);
    t.languages = langs.languages;
    t.defaultLanguage = langs.defaultLanguage;
    t.showLanguageSwitcher = (t.language_switcher ?? cfg.language_switcher) !== false;
    // WebMCP bridge (issue #214 step 10): opt-in per target, unlike the
    // language switcher above — only a literal `true` enables it, so an
    // unset or misconfigured flag never silently ships client-side JS.
    t.webmcpEnabled = t.webmcp === true;
    // Unlisted sites are still scanned and their reports still built at the
    // same URLs; nothing site-wide links to them. A non-boolean is an error,
    // not a silent "listed", so a typo can't publish a site meant to be quiet.
    if (t.unlisted != null && typeof t.unlisted !== 'boolean') {
      throw new Error(`unlisted in target ${t.domain} must be true or false.`);
    }
    t.unlisted = t.unlisted === true;
    // hf_only (VA) data is gitignored on purpose: pages can capture CSRF/OAuth
    // tokens. Sending it to any git repo is a separate owner decision.
    if (t.data_repo != null && t.hf_only) {
      throw new Error(`Target ${t.domain} is hf_only; its data must not be pushed to a data_repo.`);
    }
    t.dataRepo = t.data_repo != null ? validateDataRepo(t.data_repo, `target ${t.domain}`) : dataRepo;
    t.findingPolicy = mergeFindingPolicy(globalFindingPolicy, t.finding_policy ?? {});
    const policyValidation = validateFindingPolicy(t.findingPolicy, { scope: `target ${t.domain}` });
    if (policyValidation.errors.length > 0) {
      throw new Error(policyValidation.errors.join('\n'));
    }
    for (const warning of policyValidation.warnings) {
      console.warn(`[config] ${warning}`);
    }
    if (t.design_system != null) {
      const ds = String(t.design_system).toLowerCase();
      if (!DESIGN_SYSTEMS.has(ds)) {
        throw new Error(`Unsupported design_system "${t.design_system}" in target ${t.domain}. Supported: ${[...DESIGN_SYSTEMS].join(', ')}.`);
      }
      t.design_system = ds;
    }
    t.spelling_locale = resolveSpellingLocale(t.spelling_locale, `target ${t.domain}`);
    t.governmentDomains = resolveGovernmentDomains(t.government_domains, `target ${t.domain}`);
    t.evaluationReport = t.evaluation_report ?? globalEvaluationReport ?? defaultEvaluationReport(t.domain, t.governmentDomains);
    if (!EVALUATION_REPORTS.includes(t.evaluationReport)) {
      throw new Error(`target ${t.domain}: evaluation_report must be openacr, wcag-em or both`);
    }
    t.pdfAudit = resolvePdfAudit({ ...(defaults.pdf_audit ?? {}), ...(t.pdf_audit ?? {}) }, `target ${t.domain}`);
    // EARL export is opt-in and never changes a scan. `true` exports the
    // latest week; `{ enabled, week, max_assertions }` pins one week.
    t.earlExport = resolveEarlExport(t.earl_export, `target ${t.domain}`);
    // Historical screenshots are opt-in and bounded; off unless a target asks.
    t.screenshots = resolveScreenshotConfig({ ...(defaults.screenshots ?? {}), ...(t.screenshots ?? {}) }, `target ${t.domain}`);
    // Both are opt-in and data-only; a target's list replaces the global default.
    t.componentSignatures = resolveComponentSignatures(t.component_signatures ?? defaults.component_signatures, `target ${t.domain}`);
    t.pageFamilies = resolvePageFamilies(t.page_families ?? defaults.page_families, `target ${t.domain}`);
    t.consentHandling = resolveConsentHandling(t.consent_handling ?? defaults.consent_handling, t.componentSignatures, `target ${t.domain}`);
  }
  return {
    defaults,
    findingPolicy: mergeFindingPolicy(globalFindingPolicy, {}),
    sampling,
    sustainabilityMetric,
    interactiveCharts,
    languages: globalLangs.languages,
    defaultLanguage: globalLangs.defaultLanguage,
    showLanguageSwitcher: globalShowSwitcher,
    reportBaseUrl,
    dataRepo,
    storageLimits,
    weeklyReportComment,
    targets,
  };
}

const EVALUATION_REPORTS = ['openacr', 'wcag-em', 'both'];
export const DEFAULT_EARL_MAX_ASSERTIONS = 10000;

/**
 * Normalize the opt-in `earl_export` setting:
 *   false / unset       -> off
 *   true                -> latest week of this target
 *   { enabled, week, max_assertions }
 */
export function resolveEarlExport(value, where = 'config') {
  const off = { enabled: false, week: null, maxAssertions: DEFAULT_EARL_MAX_ASSERTIONS };
  if (value == null || value === false) return off;
  if (value === true) return { ...off, enabled: true };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`earl_export in ${where} must be true, false or an object.`);
  }
  const unknown = Object.keys(value).filter((key) => !['enabled', 'week', 'max_assertions'].includes(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown earl_export key(s) ${unknown.join(', ')} in ${where}. Known: enabled, week, max_assertions.`);
  }
  if (value.enabled != null && typeof value.enabled !== 'boolean') {
    throw new Error(`earl_export.enabled in ${where} must be true or false.`);
  }
  if (value.week != null && !/^\d{4}-W\d{2}$/.test(String(value.week))) {
    throw new Error(`earl_export.week in ${where} must be an ISO week such as 2026-W23.`);
  }
  const max = value.max_assertions ?? DEFAULT_EARL_MAX_ASSERTIONS;
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(`earl_export.max_assertions in ${where} must be a positive integer.`);
  }
  return {
    enabled: value.enabled ?? true,
    week: value.week != null ? String(value.week) : null,
    maxAssertions: max,
  };
}
const US_COUNTRY_NAMES = new Set(['united states', 'united states of america', 'us', 'usa']);

// OpenACR is a US procurement format; elsewhere the W3C WCAG-EM report is the
// recognised website evaluation. Unless a fleet chooses, only a site in a US
// government namespace (built in, or a government_domains entry naming the
// United States) gets OpenACR.
export function defaultEvaluationReport(domain, governmentDomains = []) {
  const country = String(governmentDomain(domain, governmentDomains)?.country ?? '').trim().toLowerCase().replace(/\./g, '');
  return US_COUNTRY_NAMES.has(country) ? 'openacr' : 'wcag-em';
}

function validateDataRepo(repo, where) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    throw new Error(`data_repo "${repo}" in ${where} must look like "owner/name".`);
  }
  return repo;
}

function resolveSpellingLocale(value, where) {
  if (value == null) return DEFAULT_SPELLING_LOCALE;
  const locale = Object.keys(SPELLING_DICTIONARIES).find((l) => l.toLowerCase() === String(value).toLowerCase());
  if (!locale) {
    throw new Error(`Unsupported spelling_locale "${value}" in ${where}. Supported: ${Object.keys(SPELLING_DICTIONARIES).join(', ')}.`);
  }
  return locale;
}

export const PDF_AUDIT_DEFAULTS = { enabled: false, per_run: 25, max_file_mb: 25, per_file_timeout: 120, recheck_days: 90 };

function resolvePdfAudit(value, where) {
  const unknown = Object.keys(value).filter((k) => !(k in PDF_AUDIT_DEFAULTS));
  if (unknown.length) throw new Error(`Unknown pdf_audit key(s) ${unknown.join(', ')} in ${where}. Known: ${Object.keys(PDF_AUDIT_DEFAULTS).join(', ')}.`);
  const v = { ...PDF_AUDIT_DEFAULTS, ...value };
  if (typeof v.enabled !== 'boolean') throw new Error(`pdf_audit.enabled in ${where} must be true or false.`);
  for (const k of ['per_run', 'max_file_mb', 'per_file_timeout', 'recheck_days']) {
    if (!(typeof v[k] === 'number' && v[k] > 0)) throw new Error(`pdf_audit.${k} in ${where} must be a positive number.`);
  }
  return { enabled: v.enabled, perRun: Math.floor(v.per_run), maxFileMb: v.max_file_mb, perFileTimeout: Math.floor(v.per_file_timeout), recheckDays: v.recheck_days };
}

const SUFFIX_RE = /^\.?[a-z0-9-]+(\.[a-z0-9-]+)*$/;

function resolveGovernmentDomains(value, where) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(`government_domains in ${where} must be a list of { suffix, country }.`);
  return value.map((d) => {
    const suffix = String(d?.suffix ?? '').trim().toLowerCase();
    const country = String(d?.country ?? '').trim();
    if (!SUFFIX_RE.test(suffix) || !country) {
      throw new Error(`government_domains entry ${JSON.stringify(d)} in ${where} needs a suffix such as ".gob.mx" and a country.`);
    }
    return { suffix: suffix.startsWith('.') ? suffix : `.${suffix}`, country };
  });
}

// CI checks out one data repo into data/ for every non-hf_only target, so a
// split across several repos is refused until the workflows support it.
export function ciDataRepo(config) {
  const repos = [...new Set(config.targets.filter((t) => !t.hf_only).map((t) => t.dataRepo))];
  if (repos.length > 1) {
    throw new Error(`CI supports one data_repo for all non-hf_only targets; found ${repos.join(', ')}.`);
  }
  return repos[0] ?? config.dataRepo;
}

/**
 * Normalize and validate a languages list + default language, with a fallback
 * (used so per-target settings inherit the global default when unset). Every
 * locale must be supported, the list is de-duplicated, and the default must be
 * one of the listed languages. Returns { languages, defaultLanguage }.
 */
export function resolveLanguages(langsRaw, defaultRaw, where, fallback) {
  if (langsRaw == null && defaultRaw == null && fallback) return fallback;
  const languages = [...new Set(langsRaw ?? fallback?.languages ?? ['en'])];
  if (languages.length === 0) languages.push('en');
  for (const l of languages) {
    if (!SUPPORTED_LOCALES.includes(l)) {
      throw new Error(`Unsupported language "${l}" in ${where}. Supported: ${SUPPORTED_LOCALES.join(', ')}.`);
    }
  }
  const defaultLanguage = defaultRaw ?? fallback?.defaultLanguage ?? languages[0];
  if (!languages.includes(defaultLanguage)) {
    throw new Error(`default_language "${defaultLanguage}" in ${where} is not in its languages list [${languages.join(', ')}].`);
  }
  return { languages, defaultLanguage };
}

/** Filesystem-safe identifier for a domain. Stable across runs. */
export function domainKey(domain) {
  return domain.toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '').replace(/[^a-z0-9.-]/g, '_');
}

/**
 * Resolve a CLI target name leniently.
 *
 * Accepts an exact key/domain, or a parent domain when it identifies exactly
 * one target (e.g. "example.gov" -> "www.example.gov"). Ambiguous bare domains
 * list the choices instead of guessing; a typo lists configured keys.
 */
export function resolveTargetQuery(config, query) {
  const normalized = String(query ?? '').trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  const targets = config.targets ?? [];
  if (!normalized) throw new Error('A target domain or key is required');
  const exact = targets.filter((target) => target.key === normalized || target.domain.toLowerCase() === normalized);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new Error(`Target "${query}" is ambiguous: ${exact.map((target) => target.key).join(', ')}`);
  }
  const parentMatches = targets.filter((target) => {
    const domain = target.domain.toLowerCase();
    return domain.endsWith(`.${normalized}`) || `www.${normalized}` === domain;
  });
  if (parentMatches.length === 1) return parentMatches[0];
  if (parentMatches.length > 1) {
    throw new Error(`Target "${query}" is ambiguous. Use one of: ${parentMatches.map((target) => target.key).join(', ')}`);
  }
  throw new Error(`Unknown target "${query}". Configured keys: ${targets.map((target) => target.key).join(', ')}`);
}

export function getTarget(config, domainOrKey) {
  const k = domainKey(domainOrKey);
  const t = config.targets.find((t) => t.key === k || t.domain === domainOrKey);
  if (!t) throw new Error(`No target configured for "${domainOrKey}". Add it to config/targets.yml.`);
  return t;
}

/**
 * Load a deployment profile from `config/profiles/<name>.yml`. A profile is a
 * *selection* over the targets registry plus report branding — it never
 * restates scan settings (see config/profiles/README.md). Returns `null` for
 * an unset/empty name, so callers can treat "no profile" as "full site,
 * default branding" (the GitHub Pages behavior, unchanged).
 */
export function loadProfile(name) {
  if (!name) return null;
  const file = path.join(DIRS.config, 'profiles', `${name}.yml`);
  if (!fs.existsSync(file)) {
    throw new Error(`No profile config/profiles/${name}.yml. See config/profiles/README.md.`);
  }
  const p = YAML.parse(fs.readFileSync(file, 'utf8')) ?? {};
  const keys = new Set((p.targets ?? []).map((t) => domainKey(t)));
  return {
    name: p.name ?? name,
    targetKeys: keys,
    branding: p.branding ?? {},
    reportBaseUrl: p.report_base_url || '',
  };
}

/**
 * Restrict a loaded config to a profile's selected targets. Returns the config
 * unchanged when `profile` is null. Never mutates input. A profile naming a
 * target absent from targets.yml is a config error worth failing loudly on.
 */
export function applyProfile(config, profile) {
  if (!profile) return config;
  const selected = config.targets.filter((t) => profile.targetKeys.has(t.key));
  const missing = [...profile.targetKeys].filter((k) => !config.targets.some((t) => t.key === k));
  if (missing.length) {
    throw new Error(`Profile "${profile.name}" names targets not in targets.yml: ${missing.join(', ')}`);
  }
  return { ...config, targets: selected, profile };
}
