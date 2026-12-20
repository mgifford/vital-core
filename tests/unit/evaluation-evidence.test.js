import { test } from 'node:test';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import { buildAcrData, buildAcrYaml, renderAcrHtml } from '../../src/lib/acr.js';
import { buildWcagEmData, renderWcagEmHtml } from '../../src/lib/wcag-em.js';

const url = (suffix) => `https://example.org/${suffix}`;
const rule = (urls, pages = urls.length, tags = ['wcag143']) => ({
  pages, tags, affectedPages: urls.map((u) => ({ url: url(u) })),
  examplePages: urls.slice(0, 3).map(url),
});
const base = {
  week: '2026-W51', generatedAt: '2026-12-20T12:00:00Z', pagesScanned: 100,
  axe: { pagesScanned: 100, rules: {} }, alfa: { pagesScanned: 5, rules: {} },
};
const target = { domain: 'example.org', findingPolicy: { conformance: { version: '2.2', level: 'AA' } } };

test('multiple complete rule lists produce a distinct URL union without double counting', () => {
  const summary = { ...base, axe: { pagesScanned: 100, rules: {
    'contrast-1': rule(['a', 'b']), 'contrast-2': rule(['b', 'c']),
  }} };
  const criterion = buildAcrData(summary).scMap.get('1.4.3');
  assert.equal(criterion.pagesAffected, 3);
  assert.equal(criterion.pagesAffectedBasis, 'exact');
  assert.equal(criterion.adherence, 'not-evaluated');
  assert.deepEqual(criterion.engineEvidence, [
    { engine: 'axe-core', pages_affected: 3, pages_affected_basis: 'exact', tested_pages: 100 },
  ]);
});

test('capped or absent URL lists yield a conservative lower bound, not an exact union', () => {
  const summary = { ...base, axe: { pagesScanned: 100, rules: {
    'contrast-1': rule(['a', 'b'], 10), 'contrast-2': rule(['c', 'd'], 8),
  }} };
  const criterion = buildAcrData(summary).scMap.get('1.4.3');
  assert.equal(criterion.pagesAffected, 10);
  assert.equal(criterion.pagesAffectedBasis, 'lower_bound');
  const data = buildWcagEmData(target, summary, summary.week);
  const c = data.results.criteria.find((x) => x.sc === '1.4.3');
  assert.equal(c.pages_affected_basis, 'lower_bound');
  assert.match(c.note, /at least 10/);
  assert.match(renderWcagEmHtml(target, summary, summary.week, data), /at least 10/);
});

test('Alfa evidence is not divided by axe coverage; no automated adherence classification', () => {
  const summary = { ...base, alfa: { pagesScanned: 5, rules: {
    'sia-r12': rule(['a'], 1, []),
  }} };
  const acr = buildAcrData(summary);
  const criterion = acr.scMap.get('4.1.2');
  assert.equal(criterion.adherence, 'not-evaluated');
  assert.deepEqual(criterion.engineEvidence, [
    { engine: 'Alfa', pages_affected: 1, pages_affected_basis: 'exact', tested_pages: 5 },
  ]);
  const yaml = YAML.parse(buildAcrYaml(target, summary, summary.week, acr));
  const value = yaml.chapters.success_criteria_level_a.criteria.find((x) => x.num === '4.1.2').components[0].adherence;
  assert.equal(value.level, 'not-evaluated');
  assert.match(value.notes, /Alfa: 1 of 5 engine-tested page/);
  assert.match(renderAcrHtml(target, summary, summary.week, acr), /Alfa: 1 of 5 engine-tested page/);
});

test('WCAG-EM uses configured version and level; 4.1.3 was introduced in 2.1', () => {
  const get = (version, level = 'AA') => buildWcagEmData({
    ...target, findingPolicy: { conformance: { version, level } },
  }, base, base.week).results.criteria;
  assert.equal(get('2.0').some((x) => x.sc === '4.1.3'), false);
  assert.ok(get('2.0').some((x) => x.sc === '4.1.1'));
  assert.ok(get('2.1').some((x) => x.sc === '4.1.1'));
  assert.equal(get('2.1').find((x) => x.sc === '4.1.3').introduced_in, '2.1');
  assert.equal(get('2.2').some((x) => x.sc === '4.1.1'), false);
  assert.ok(get('2.2', 'A').every((x) => x.level === 'A'));
  assert.equal(buildAcrData(base).scMap.get('4.1.3').ver, '2.1');
});

test('missing denominator or missing distinct audited count remains unknown', () => {
  const summary = { ...base, axe: { rules: {
    'contrast-1': rule(['a', 'b'], 10),
  }} };
  const acr = buildAcrData(summary);
  const c = acr.scMap.get('1.4.3');
  assert.equal(c.engineEvidence[0].tested_pages, null);
  const data = buildWcagEmData(target, summary, summary.week);
  assert.equal(data.sample.pages_audited, null);
  assert.match(data.results.criteria.find((x) => x.sc === '1.4.3').note, /denominator unavailable/);
  assert.match(renderWcagEmHtml(target, summary, summary.week, data), /100 \/ Not recorded/);
  assert.equal(YAML.parse(buildAcrYaml(target, summary, summary.week, acr)).report_date, '2026-12-20');
});

test('jurisdiction does not change the explicitly selected WCAG criteria catalog', () => {
  for (const [version, total] of [['2.0', 38], ['2.1', 50], ['2.2', 55]]) {
    const data = buildWcagEmData({
      domain: 'example.org', findingPolicy: { conformance: { version, level: 'AA' } },
    }, base, base.week);
    assert.equal(data.results.criteria_total, total);
  }
});

test('overlapping axe and Alfa evidence has a distinct union with separate denominators', () => {
  const summary = { ...base,
    axe: { pagesScanned: 100, rules: { 'aria-input-field-name': rule(['a', 'b'], 2, ['wcag412']) } },
    alfa: { pagesScanned: 5, rules: { 'sia-r12': rule(['b', 'c'], 2, []) } },
  };
  const criterion = buildAcrData(summary).scMap.get('4.1.2');
  assert.equal(criterion.pagesAffected, 3);
  assert.equal(criterion.pagesAffectedBasis, 'exact');
  assert.deepEqual(criterion.engineEvidence, [
    { engine: 'axe-core', pages_affected: 2, pages_affected_basis: 'exact', tested_pages: 100 },
    { engine: 'Alfa', pages_affected: 2, pages_affected_basis: 'exact', tested_pages: 5 },
  ]);
  summary.alfa.rules['sia-r12'] = rule(['d', 'e'], 2, []);
  assert.equal(buildAcrData(summary).scMap.get('4.1.2').pagesAffected, 4);
  summary.alfa.rules['sia-r12'] = rule(['d', 'e'], 4, []);
  const capped = buildAcrData(summary).scMap.get('4.1.2');
  assert.equal(capped.pagesAffected, 4);
  assert.equal(capped.pagesAffectedBasis, 'lower_bound');
});

test('accepts lower-case level A and trimmed version as config validation does', () => {
  const data = buildWcagEmData({
    domain: 'example.org', findingPolicy: { conformance: { version: ' 2.1 ', level: 'a' } },
  }, base, base.week);
  assert.equal(data.evaluation.conformance_target.level, 'A');
  assert.equal(data.results.criteria_scope.level, 'A');
  assert.ok(data.results.criteria.every((c) => c.level === 'A'));
  assert.ok(data.results.criteria.some((c) => c.sc === '4.1.1'));
});
