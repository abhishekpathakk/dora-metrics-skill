import test from 'node:test';
import assert from 'node:assert/strict';
import { compute, rate, belowTarget, parseArgs, deploymentsToRecords } from '../skills/dora-metrics/scripts/dora.mjs';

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

test('a failed run is not a change failure; a fix in the next deploy is a candidate, not a confirmed failure', () => {
  const r = compute({ deploys: structuredClone(deploys), commits, since, now, revList });
  assert.equal(r.deployments, 5);
  assert.equal(r.successful_deployments, 4);
  assert.equal(r.metrics.deployment_frequency_per_week, 2);
  // run 4 failed in the pipeline: reported, not counted
  assert.deepEqual(r.failed_runs.map((f) => f.id), ['4']);
  // deploy 2 was followed by "fix: search crash": possible failure, shown as a range
  assert.equal(r.failures.length, 0);
  assert.deepEqual(r.failure_candidates.map((f) => f.id), ['2']);
  assert.equal(r.metrics.change_failure_rate_pct, 0);
  assert.equal(r.metrics.change_failure_rate_upper_pct, 25);
  assert.equal(r.levels.change_failure_rate_upper, 'medium'); // 25% > 20%
  assert.equal(r.metrics.failed_deployment_recovery_hours, null);
  assert.equal(r.metrics.deployment_rework_rate_pct, 25);
});

test('a revert in the next deploy confirms a change failure', () => {
  const c = [{ sha: 'r1', at: at(1), subject: 'feat: new header' }, { sha: 'r2', at: at(3), subject: 'Revert "feat: new header"' }];
  const d = [
    { id: 'a', status: 'success', start: at(1.5), end: at(2), sha: 'r1' },
    { id: 'b', status: 'success', start: at(3.5), end: at(4), sha: 'r2' },
  ];
  const rl = (from, to) => (from ? ['r2'] : ['r1']);
  const r = compute({ deploys: d, commits: c, since, now, revList: rl });
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0].reason, /reverted by deploy b/);
  assert.equal(r.failures[0].recovered_in_hours, 2);
  assert.equal(r.metrics.change_failure_rate_pct, 50);
  assert.equal(r.metrics.change_failure_rate_upper_pct, 50);
});

test('known failures (exact mode) replace inference and use the named fix for recovery', () => {
  const r = compute({ deploys: structuredClone(deploys), commits, since, now, revList, knownFailures: [{ sha: 'a1', fixed_by: 'a3', reason: 'login broke' }] });
  assert.deepEqual(r.failures.map((f) => f.id), ['1']);
  assert.equal(r.failure_candidates.length, 0);
  assert.equal(r.failures[0].recovered_in_hours, 32); // deploy 1 live at 2.5h, fixed when deploy 3 ended at 34.5h
  assert.equal(r.metrics.change_failure_rate_pct, 25);
  assert.equal(r.metrics.change_failure_rate_upper_pct, null);
  assert.equal(r.failure_source, 'known failures list');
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

test('github deployments: latest terminal status wins, inactive is not a rollback, redeploying an old sha is', () => {
  const st = (state, h) => ({ state, created_at: new Date(at(h)).toISOString() });
  const iso = (h) => new Date(at(h)).toISOString();
  const recs = deploymentsToRecords([
    { id: 1, sha: 's1', created_at: iso(1), statuses: [st('in_progress', 1), st('success', 1.2), st('inactive', 5)] },
    { id: 2, sha: 's2', created_at: iso(5), statuses: [st('failure', 5.1)] },
    { id: 3, sha: 's3', created_at: iso(6), statuses: [st('success', 6.2)] },
    { id: 4, sha: 's1', created_at: iso(7), statuses: [st('success', 7.1)] },
    { id: 5, sha: 's4', created_at: iso(8), statuses: [st('pending', 8)] },
  ]);
  assert.deepEqual(recs.map((r) => [r.id, r.status]), [['1', 'success'], ['2', 'failure'], ['3', 'success'], ['4', 'success']]);
  assert.equal(recs[0].remediated, undefined); // inactive alone is normal supersession
  assert.equal(recs[2].remediated, true);      // s3 was replaced by a redeploy of s1
  assert.equal(recs[3].rollback, true);
  const r = compute({ deploys: recs, commits: [], since, now });
  assert.equal(r.failed_runs.length, 1);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0].reason, /rolled back by deploy 4/);
  assert.equal(r.failure_candidates.length, 0);
  assert.equal(r.metrics.deployment_rework_rate_pct, 33.3);
});

test('a quoted revert days later confirms the deploy that shipped the reverted commit, not the one before it', () => {
  const c = [
    { sha: 'q1', at: at(1), subject: 'feat: new checkout' },
    { sha: 'q2', at: at(30), subject: 'docs: typo' },
    { sha: 'q3', at: at(100), subject: 'Revert "feat: new checkout"' },
  ];
  const d = [
    { id: 'a', status: 'success', start: at(2), end: at(2.5), sha: 'q1' },
    { id: 'b', status: 'success', start: at(31), end: at(31.5), sha: 'q2' },
    { id: 'c', status: 'success', start: at(101), end: at(101.5), sha: 'q3' },
  ];
  const order = ['q1', 'q2', 'q3'];
  const rl = (from, to) => order.slice(from ? order.indexOf(from) + 1 : 0, order.indexOf(to) + 1);
  const r = compute({ deploys: d, commits: c, since, now, revList: rl });
  assert.deepEqual(r.failures.map((f) => f.id), ['a']);
  assert.equal(r.failures[0].recovered_in_hours, 99); // live at 2.5h, revert live at 101.5h
  assert.equal(r.failure_candidates.length, 0);
});

test('a fix a week later still makes the deploy before it a candidate, with the gap shown', () => {
  const c = [{ sha: 'w1', at: at(1), subject: 'feat: export' }, { sha: 'w2', at: at(170), subject: 'fix: export encoding' }];
  const d = [
    { id: 'a', status: 'success', start: at(2), end: at(2.5), sha: 'w1' },
    { id: 'b', status: 'success', start: at(171), end: at(171.5), sha: 'w2' },
  ];
  const rl = (from) => (from ? ['w2'] : ['w1']);
  const r = compute({ deploys: d, commits: c, since, now, revList: rl });
  assert.equal(r.failures.length, 0);
  assert.deepEqual(r.failure_candidates.map((f) => f.id), ['a']);
  assert.match(r.failure_candidates[0].reason, /7\.0 days later/);
  assert.equal(r.metrics.change_failure_rate_upper_pct, 50);
});

test('fixes and reverts scoped to ci, test or docs are not production failures', () => {
  const c = [
    { sha: 'n1', at: at(1), subject: 'feat: pricing page' },
    { sha: 'n2', at: at(3), subject: 'revert(ci): restore original workflow triggers' },
    { sha: 'n3', at: at(5), subject: 'fix(test): flaky e2e selector' },
  ];
  const d = [
    { id: 'a', status: 'success', start: at(1.5), end: at(2), sha: 'n1' },
    { id: 'b', status: 'success', start: at(3.5), end: at(4), sha: 'n2' },
    { id: 'c', status: 'success', start: at(5.5), end: at(6), sha: 'n3' },
  ];
  const order = ['n1', 'n2', 'n3'];
  const rl = (from, to) => order.slice(from ? order.indexOf(from) + 1 : 0, order.indexOf(to) + 1);
  const r = compute({ deploys: d, commits: c, since, now, revList: rl });
  assert.equal(r.failures.length, 0);
  assert.equal(r.failure_candidates.length, 0);
});
