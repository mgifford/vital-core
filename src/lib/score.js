/**
 * An automated accessibility health snapshot per domain,
 * designed to drive action — not a conformance grade or an award.
 *
 * Why not "share of perfectly clean pages": with two strict engines
 * (axe + Alfa), almost every real government page has at least one minor
 * finding, so "perfectly clean" is ~0 everywhere and every site collapses
 * to F. That score differentiates nothing.
 *
 * Instead we score the TYPICAL page's burden — the median issues per page
 * — against realistic government-web benchmarks. This spreads sites
 * across a curve, rewards reducing the everyday burden (the thing teams
 * can actually act on), and makes an F genuinely rare and bad.
 *
 * Benchmark anchors (median axe findings per page), originally from observed
 * government sites:
 *   ~0   -> 100   exceptional
 *   2    -> 90    (A) very good
 *   4    -> 80    (B) good
 *   6    -> 70    (C) typical / acceptable
 *   10   -> 55    (D) needs work
 *   16   -> 40    (F) poor
 *   30+  -> ~20   severe
 * A typical site lands around C, better and worse sites spread around it.
 */

// Piecewise-linear map from median issues/page to a 0-100 score, through
// the benchmark anchors above. Monotonic: fewer issues always scores higher.
const ANCHORS = [
  [0, 100], [2, 90], [4, 80], [6, 70], [10, 55], [16, 40], [30, 20], [60, 5],
];

function scoreFromDensity(median) {
  if (median <= 0) return 100;
  for (let i = 1; i < ANCHORS.length; i++) {
    const [x0, y0] = ANCHORS[i - 1];
    const [x1, y1] = ANCHORS[i];
    if (median <= x1) {
      const t = (median - x0) / (x1 - x0);
      return Math.round(y0 + t * (y1 - y0));
    }
  }
  return ANCHORS[ANCHORS.length - 1][1]; // floor for very high densities
}

export function scoreFor(summary) {
  // The score is a snapshot of axe-tested pages only; an unevaluated
  // page or a missing value must never be treated as zero violations.
  const axePages = summary?.axe?.pagesScanned;
  const medianIssues = summary?.axe?.medianViolations;
  const dirtyPages = summary?.axe?.pagesWithViolations;
  if (!Number.isSafeInteger(axePages) || axePages <= 0 ||
      !Number.isFinite(medianIssues) || medianIssues < 0 ||
      !Number.isSafeInteger(dirtyPages) || dirtyPages < 0 || dirtyPages > axePages ||
      (dirtyPages === 0 && medianIssues > 0) ||
      (summary.pagesAudited != null && (!Number.isSafeInteger(summary.pagesAudited) || summary.pagesAudited < axePages))) {
    return null;
  }

  const score = scoreFromDensity(medianIssues);
  const cleanShare = Math.round((1 - dirtyPages / axePages) * 100);

  return { score, grade: grade(score), band: band(score), medianIssues, cleanShare };
}

/**
 * Letter grade calibrated to the density scale above, so a typical
 * government site (~6 issues/page) lands at C — not F. An F now means
 * the typical page carries a heavy, unusual burden.
 */
export function grade(score) {
  if (score >= 85) return 'A';
  if (score >= 75) return 'B';
  if (score >= 65) return 'C';
  if (score >= 50) return 'D';
  return 'F';
}

/** Plain-language band label (avoids school-grade baggage where useful). */
export function band(score) {
  if (score >= 85) return 'Leading';
  if (score >= 75) return 'On track';
  if (score >= 65) return 'Typical';
  if (score >= 50) return 'Needs work';
  return 'At risk';
}
/**
 * Score change on the canonical matched axe sample for the latest stored week
 * and its comparison week. A different sample or missing version evidence
 * cannot establish improvement. Historical whole-week scores are snapshots.
 */
export function trajectory(series) {
  if (!series || series.length < 2) return null;
  const latest = series[series.length - 1];
  const previous = series[series.length - 2];
  const comparison = latest.comparison;
  const axe = comparison?.engines?.axe;
  const median = axe?.metrics?.median_findings;
  if (!scoreFor(latest) || !scoreFor(previous) ||
      comparison?.week !== latest.week || comparison?.previous_week !== previous.week ||
      axe?.status !== 'comparable' || axe.version_status !== 'same' ||
      !Number.isSafeInteger(axe.matched_pages) || axe.matched_pages <= 0 ||
      !Number.isFinite(median?.previous) || median.previous < 0 ||
      !Number.isFinite(median?.current) || median.current < 0) return null;
  const delta = scoreFromDensity(median.current) - scoreFromDensity(median.previous);
  const direction = delta >= 3 ? 'improving' : delta <= -3 ? 'worsening' : 'stable';
  return { direction, delta, fromWeek: comparison.previous_week, matchedPages: axe.matched_pages };
}
