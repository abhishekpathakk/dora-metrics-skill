import test from 'node:test';
import assert from 'node:assert/strict';
import { compute, rate, belowTarget, parseArgs } from '../skills/dora-metrics/scripts/dora.mjs';

const H = 36e5;
const T0 = Date.parse('2026-01-01T00:00:00Z');
const at = (h) => T0 + h * H;
const now = at(24 * 14);
const since = T0;

const commits = [
  { sha: 'a1', at: at(1), subject: 'feat: add login' },
  { sha: 'a2', at: at(30), subject: 'feat: add search' },
  { sha: 'a3', at: at(33), subject: 'fix: search crash on empty query' },
  { sha: 'a4', at: at(100), subject: 'docs: readme' },
];
const deploys = [
  { id: '1', status: 'success', start: at(2), end: at(2.5), sha: 'a1' },
  { id: '2', status: 'success', start: at(31), end: at(31.5), sha: 'a2' },
  { id: '3', status: 'success', start: at(34), end: at(34.5), sha: 'a3' },
  { id: '4', status: 'failure', start: at(200), end: at(200.2) },
  { id: '5', status: 'success', start: at(202), end: at(203) },
];
const revList = (from, to) => ['a1', 'a2', 'a3'].slice(from ? ['a1', 'a2', 'a3'].indexOf(from) + 1 : 0, ['a1', 'a2', 'a3'].indexOf(to) + 1).reverse();

test('a failed run is not a change failure; a live deploy that needed a fix is', () => {
  const r = compute({ deploys: structuredClone(deploys), commits, since, now, revList });
  assert.equal(r.deployments, 5);
  assert.equal(r.successful_deployments, 4);
  assert.equal(r.metrics.deployment_frequency_per_week, 2);
  // run 4 failed in the pipeline: reported, not counted
  assert.deepEqual(r.failed_runs.map((f) => f.id), ['4']);
  // deploy 2 went live and was fixed by deploy 3 (2.5h after it went live -> recovered when 3 ended)
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0].reason, /fixed by deploy 3/);
  assert.equal(r.failures[0].recovered_in_hours, 3);
  assert.equal(r.metrics.change_failure_rate_pct, 25);
  assert.equal(r.metrics.deployment_rework_rate_pct, 25);
});

test('records marked rolled back count as change failures', () => {
  const d = [
    { id: 'a', status: 'success', start: at(1), end: at(1.5), remediated: true },
    { id: 'b', status: 'success', start: at(2), end: at(2.5) },
  ];
  const r = compute({ deploys: d, commits: [], since, now });
  assert.equal(r.failures.length, 1);
  assert.equal(r.failures[0].recovered_in_hours, 1);
  assert.equal(r.metrics.change_failure_rate_pct, 50);
});

test('lead time uses the deploy that shipped each commit', () => {
  const r = compute({ deploys: structuredClone(deploys), commits, since, now, revList });
  // a1: 1.5h, a2: 1.5h, a3: 1.5h, a4 (time-matched to deploy 5): 103h -> median 1.5
  assert.equal(r.metrics.change_lead_time_hours, 1.5);
  assert.deepEqual(r.unshipped_commits, []);
});

test('reports commits not deployed yet', () => {
  const r = compute({ deploys: structuredClone(deploys).slice(0, 3), commits, since, now, revList });
  assert.deepEqual(r.unshipped_commits, ['a4 docs: readme']);
});

test('no deploys gives n/a, not zero', () => {
  const r = compute({ deploys: [], commits, since, now });
  assert.equal(r.metrics.deployment_frequency_per_week, null);
  assert.equal(r.metrics.change_failure_rate_pct, null);
  assert.deepEqual(r.levels, {});
});

test('rates against DORA 2024 levels', () => {
  assert.deepEqual(rate({ deployment_frequency_per_week: 10, change_lead_time_hours: 3, change_failure_rate_pct: 4, failed_deployment_recovery_hours: 0.5 }),
    { deployment_frequency: 'elite', change_lead_time: 'elite', change_failure_rate: 'elite', failed_deployment_recovery: 'elite' });
  assert.deepEqual(rate({ deployment_frequency_per_week: 0.1, change_lead_time_hours: 2000, change_failure_rate_pct: 55, failed_deployment_recovery_hours: 400 }),
    { deployment_frequency: 'low', change_lead_time: 'low', change_failure_rate: 'low', failed_deployment_recovery: 'low' });
  assert.equal(rate({ deployment_frequency_per_week: 2, change_lead_time_hours: null, change_failure_rate_pct: null, failed_deployment_recovery_hours: null }).deployment_frequency, 'high');
});

test('belowTarget lists metrics under the target', () => {
  assert.deepEqual(belowTarget({ deployment_frequency: 'elite', change_failure_rate: 'medium' }, 'high'), ['change_failure_rate']);
  assert.deepEqual(belowTarget({ deployment_frequency: 'medium' }, 'medium'), []);
});

test('parseArgs validates the target', () => {
  assert.equal(parseArgs(['--days', '7']).days, 7);
  assert.throws(() => parseArgs(['--target', 'great']));
});
