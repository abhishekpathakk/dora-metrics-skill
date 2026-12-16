#!/usr/bin/env node
// dora.mjs: the five DORA metrics from your git history and your deploy records,
// rated against the DORA 2024 performance levels. Zero dependencies, Node 18+.
//
// Run `node dora.mjs --help` for usage.

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const HOUR = 36e5;
const DAY = 24 * HOUR;
const TIERS = ['elite', 'high', 'medium', 'low'];
const SLACK = 15 * 60e3;

const HELP = `
dora.mjs: DORA metrics from git + your deploy records

Deploy sources (pick one with --source, or let it auto-detect):
  github   GitHub Actions runs of your deploy workflow (needs the gh CLI, logged in)
           --workflow deploy.yml  [--repo owner/name]  [--branch main]
  amplify  AWS Amplify jobs (needs the aws CLI)
           --app <appId>  [--branch main]  [--region us-east-1]
  tags     every git tag matching --pattern (default "v*") counts as a successful deploy
  file     a JSON file of deploys: [{ "id", "status": "success"|"failure", "start", "end", "sha"? }]
           --file deploys.json

Options:
  --days N             window to measure (default 30)
  --rework-window H    hours after a deploy in which a fix/hotfix/revert deploy marks it failed (default 24)
  --target TIER        elite | high | medium | low: the level you want to meet (default high)
  --check              exit with code 1 if any rated metric is below --target (for CI)
  --json               machine-readable output
  --repo-dir PATH      git repository to read (default: current directory)
`;

// ---------- args ----------
export function parseArgs(argv) {
  const o = { days: 30, reworkWindow: 24, target: 'high', pattern: 'v*', branch: 'main', region: 'us-east-1', repoDir: '.' };
  const map = { 'rework-window': 'reworkWindow', 'repo-dir': 'repoDir' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = map[a.slice(2)] || a.slice(2);
    if (['json', 'check', 'help'].includes(key)) { o[key] = true; continue; }
    o[key] = argv[++i];
  }
  o.days = Number(o.days);
  o.reworkWindow = Number(o.reworkWindow);
  if (!TIERS.includes(o.target)) throw new Error(`--target must be one of ${TIERS.join(', ')}`);
  return o;
}

const sh = (cmd, args, cwd) => execFileSync(cmd, args, { encoding: 'utf8', cwd, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
const has = (cmd) => { try { sh(cmd, ['--version']); return true; } catch { return false; } };

// ---------- deploy sources ----------
function fromGithub(o, since) {
  if (!o.workflow) throw new Error('--source github needs --workflow <file.yml>');
  const repo = o.repo || sh('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], o.repoDir).trim();
  const created = `>=${new Date(since).toISOString().slice(0, 10)}`;
  const runs = JSON.parse(sh('gh', ['api', '--paginate', '--slurp',
    `repos/${repo}/actions/workflows/${o.workflow}/runs?branch=${encodeURIComponent(o.branch)}&created=${encodeURIComponent(created)}&per_page=100`], o.repoDir))
    .flatMap((p) => p.workflow_runs);
  return runs
    .filter((r) => r.status === 'completed' && ['success', 'failure'].includes(r.conclusion))
    .map((r) => ({ id: String(r.run_number), status: r.conclusion, start: Date.parse(r.run_started_at || r.created_at), end: Date.parse(r.updated_at), sha: r.head_sha }));
}

function fromAmplify(o, since) {
  if (!o.app) throw new Error('--source amplify needs --app <appId>');
  const jobs = [];
  let token;
  do {
    const a = ['amplify', 'list-jobs', '--app-id', o.app, '--branch-name', o.branch, '--region', o.region, '--output', 'json', '--max-items', '100'];
    if (token) a.push('--starting-token', token);
    const out = JSON.parse(sh('aws', a));
    jobs.push(...out.jobSummaries);
    token = out.NextToken;
    if (out.jobSummaries.some((j) => Date.parse(j.startTime) < since)) break;
  } while (token);
  return jobs
    .filter((j) => ['SUCCEED', 'FAILED'].includes(j.status))
    .map((j) => ({ id: j.jobId, status: j.status === 'SUCCEED' ? 'success' : 'failure', start: Date.parse(j.startTime), end: Date.parse(j.endTime || j.startTime), sha: j.commitId && j.commitId !== 'HEAD' ? j.commitId : undefined }));
}

function fromTags(o) {
  const out = sh('git', ['for-each-ref', `refs/tags/${o.pattern}`, '--format=%(refname:short)%09%(*objectname)%(objectname)%09%(creatordate:iso-strict)'], o.repoDir).trim();
  return out.split('\n').filter(Boolean).map((l) => {
    const [tag, shas, date] = l.split('\t');
    const t = Date.parse(date);
    return { id: tag, status: 'success', start: t, end: t, sha: shas.slice(0, 40) };
  });
}

function fromFile(o) {
  const raw = JSON.parse(readFileSync(o.file, 'utf8'));
  return raw.map((d, i) => ({
    id: String(d.id ?? i + 1),
    // "rolled_back" / "remediated": it reached production, then needed recovery
    status: /^(success|succeed|succeeded|ok|rolled_back|remediated)$/i.test(d.status) ? 'success' : 'failure',
    remediated: /^(rolled_back|remediated)$/i.test(d.status) || d.remediated === true,
    start: Date.parse(d.start), end: Date.parse(d.end ?? d.start), sha: d.sha,
  }));
}

function detectSource(o) {
  if (o.source) return o.source;
  if (o.file) return 'file';
  if (o.workflow) return 'github';
  if (o.app) return 'amplify';
  return 'tags';
}

export function loadDeploys(o, since) {
  const src = detectSource(o);
  const fn = { github: fromGithub, amplify: fromAmplify, tags: fromTags, file: fromFile }[src];
  if (!fn) throw new Error(`unknown --source ${src}`);
  return { source: src, deploys: fn(o, since) };
}

export function loadCommits(o, since) {
  try { sh('git', ['rev-parse', '--verify', 'HEAD'], o.repoDir); } catch { return []; } // no commits yet
  const out = sh('git', ['log', `--since=${new Date(since - 90 * DAY).toISOString()}`, '--format=%H%x09%aI%x09%s'], o.repoDir).trim();
  return out.split('\n').filter(Boolean).map((l) => {
    const [sha, date, ...rest] = l.split('\t');
    return { sha, at: Date.parse(date), subject: rest.join('\t') };
  });
}

// ---------- the maths (pure, tested) ----------
const isRework = (s) => /^(fix|hotfix|revert)\b|^Revert "/i.test(s);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function compute({ deploys, commits, since, now = Date.now(), reworkWindowHours = 24, revList }) {
  const days = (now - since) / DAY;
  const all = deploys.filter((d) => d.start >= since && d.start <= now).sort((a, b) => a.start - b.start);
  const ok = all.filter((d) => d.status === 'success');
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const shipped = new Set();
  const notes = [];

  // which commits did each successful deploy ship?
  let prevSha;
  let usedTime = false;
  for (const d of ok) {
    d.commits = [];
    if (d.sha && revList) {
      d.commits = revList(prevSha, d.sha).map((s) => bySha.get(s)).filter(Boolean).filter((c) => !shipped.has(c.sha));
      prevSha = d.sha;
    } else {
      usedTime = true;
      // a commit ships with the first deploy that ended after it (15 min slack for commit-after-deploy habits)
      d.commits = commits.filter((c) => !shipped.has(c.sha) && c.at <= d.end + SLACK && ok.find((e) => e.end + SLACK >= c.at) === d);
    }
    d.commits.forEach((c) => shipped.add(c.sha));
    d.rework = d.commits.some((c) => isRework(c.subject));
  }
  if (usedTime) notes.push('Some deploys have no commit SHA, so their commits were matched by time (first deploy that ended after the commit, 15 min slack).');

  // A failed run (build, test or deploy job) never changed production: it is a pipeline
  // failure, reported but NOT a change failure. A change failure is a deploy that went
  // live and then needed recovery: marked remediated in the records, or followed within
  // the rework window by a deploy that ships a fix/hotfix/revert commit.
  const failedRuns = all.filter((d) => d.status === 'failure').map((d) => ({ id: d.id, at: new Date(d.start).toISOString() }));
  const failures = new Map();
  ok.forEach((d, i) => {
    const next = ok[i + 1];
    if (d.remediated) failures.set(d, 'marked rolled back / remediated in the deploy records');
    else if (next && next.rework && next.start - d.end <= reworkWindowHours * HOUR) {
      failures.set(d, `fixed by deploy ${next.id} ${((next.start - d.end) / HOUR).toFixed(1)}h later: "${next.commits.find((c) => isRework(c.subject)).subject}"`);
    }
  });

  // recovery: from the moment the bad change went live to the end of the next deploy that is not itself a failure
  const failureList = [...failures].sort((a, b) => a[0].start - b[0].start).map(([d, reason]) => {
    const fix = ok.find((e) => e.start > d.start && !failures.has(e));
    return { id: d.id, at: new Date(d.end).toISOString(), reason, recovered_in_hours: fix ? round((fix.end - d.end) / HOUR, 2) : null };
  });

  const leads = ok.flatMap((d) => d.commits.filter((c) => c.at >= since).map((c) => Math.max(0, d.end - c.at) / HOUR));
  const unshipped = commits.filter((c) => c.at >= since && !shipped.has(c.sha));
  const leadMedian = median(leads);
  if (leadMedian !== null && leadMedian < 0.1) notes.push('Lead time is near zero: commits are made at deploy time (or deployed from a working tree before committing). It measures commit-to-deploy, not idea-to-deploy.');

  if (all.length && all.length < 10) notes.push(`Only ${all.length} deploys in the window: levels are not meaningful yet. Widen --days.`);

  const metrics = {
    deployment_frequency_per_week: all.length ? round((ok.length / days) * 7, 2) : null,
    change_lead_time_hours: leadMedian === null ? null : round(leadMedian, 2),
    change_failure_rate_pct: ok.length ? round((failures.size / ok.length) * 100, 1) : null,
    failed_deployment_recovery_hours: median(failureList.map((f) => f.recovered_in_hours).filter((x) => x !== null)),
    deployment_rework_rate_pct: ok.length ? round((ok.filter((d) => d.rework).length / ok.length) * 100, 1) : null,
  };
  if (metrics.failed_deployment_recovery_hours !== null) metrics.failed_deployment_recovery_hours = round(metrics.failed_deployment_recovery_hours, 2);

  return {
    window_days: round(days, 1),
    deployments: all.length,
    successful_deployments: ok.length,
    metrics,
    levels: rate(metrics),
    failures: failureList,
    failed_runs: failedRuns,
    unshipped_commits: unshipped.map((c) => `${c.sha.slice(0, 7)} ${c.subject}`),
    notes,
  };
}

const round = (x, d) => Number(x.toFixed(d));

// DORA 2024 performance levels (see references/benchmarks.md)
export function rate(m) {
  const lv = {};
  const f = m.deployment_frequency_per_week;
  if (f !== null) lv.deployment_frequency = f >= 7 ? 'elite' : f >= 1 ? 'high' : f >= 12 / 52 ? 'medium' : 'low';
  const l = m.change_lead_time_hours;
  if (l !== null) lv.change_lead_time = l < 24 ? 'elite' : l < 168 ? 'high' : l < 720 ? 'medium' : 'low';
  const c = m.change_failure_rate_pct;
  if (c !== null) lv.change_failure_rate = c <= 5 ? 'elite' : c <= 20 ? 'high' : c <= 40 ? 'medium' : 'low';
  const r = m.failed_deployment_recovery_hours;
  if (r !== null) lv.failed_deployment_recovery = r < 1 ? 'elite' : r < 24 ? 'high' : r < 168 ? 'medium' : 'low';
  return lv; // rework rate has no published DORA level: reported, not rated
}

export function belowTarget(levels, target) {
  const t = TIERS.indexOf(target);
  return Object.entries(levels).filter(([, v]) => TIERS.indexOf(v) > t).map(([k]) => k);
}

// ---------- output ----------
function print(r, o, source) {
  const m = r.metrics;
  const lv = r.levels;
  const show = (v, unit) => (v === null ? 'n/a' : `${v}${unit}`);
  const tag = (k) => (lv[k] ? `[${lv[k]}]` : '[not rated]');
  const rows = [
    ['Deployment frequency', show(m.deployment_frequency_per_week, ' / week'), tag('deployment_frequency')],
    ['Change lead time (median)', show(m.change_lead_time_hours, ' h'), tag('change_lead_time')],
    ['Change failure rate', show(m.change_failure_rate_pct, ' %'), tag('change_failure_rate')],
    ['Failed deployment recovery', show(m.failed_deployment_recovery_hours, ' h'), m.failed_deployment_recovery_hours === null ? '[no failures]' : tag('failed_deployment_recovery')],
    ['Deployment rework rate', show(m.deployment_rework_rate_pct, ' %'), '[not rated]'],
  ];
  console.log(`\nDORA metrics: last ${r.window_days} days, source: ${source}`);
  console.log(`Deployments: ${r.deployments} (${r.successful_deployments} succeeded)\n`);
  for (const [a, b, c] of rows) console.log(`  ${a.padEnd(29)}${b.padEnd(14)}${c}`);
  const below = belowTarget(lv, o.target);
  if (!r.deployments) { console.log('\nNo deploys found in this window. Check --source and its options (see --help).\n'); return; }
  console.log(`\nTarget: ${o.target}. ${below.length ? `Below target: ${below.join(', ')}` : 'All rated metrics meet it.'}`);
  if (r.failures.length) {
    console.log(`\nChange failures: went live, then needed recovery (${r.failures.length}):`);
    for (const f of r.failures) console.log(`  ${f.at.slice(0, 16).replace('T', ' ')}  deploy ${f.id}: ${f.reason}${f.recovered_in_hours === null ? ' (not yet recovered)' : `, recovered in ${f.recovered_in_hours}h`}`);
  }
  if (r.failed_runs.length) console.log(`\nFailed runs: never reached production, not counted as change failures (${r.failed_runs.length}):\n  ${r.failed_runs.map((f) => `${f.at.slice(0, 16).replace('T', ' ')}  run ${f.id}`).join('\n  ')}`);
  if (r.unshipped_commits.length) console.log(`\nCommitted but not deployed (${r.unshipped_commits.length}):\n  ${r.unshipped_commits.slice(0, 20).join('\n  ')}`);
  if (r.notes.length) console.log(`\nNotes:\n  - ${r.notes.join('\n  - ')}`);
  console.log('');
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(HELP); return; }
  if (!existsSync(`${o.repoDir}/.git`) && !has('git')) throw new Error('needs git');
  const now = Date.now();
  const since = now - o.days * DAY;
  const { source, deploys } = loadDeploys(o, since);
  const commits = loadCommits(o, since);
  const revList = (from, to) => {
    try { return sh('git', ['rev-list', from ? `${from}..${to}` : to, `--since=${new Date(since - 90 * DAY).toISOString()}`], o.repoDir).trim().split('\n').filter(Boolean); } catch { return []; }
  };
  const r = compute({ deploys, commits, since, now, reworkWindowHours: o.reworkWindow, revList });
  r.target = o.target;
  r.below_target = belowTarget(r.levels, o.target);
  if (o.json) console.log(JSON.stringify({ source, ...r }, null, 2));
  else print(r, o, source);
  if (o.check && r.below_target.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((e) => { console.error(`dora: ${e.message.split('\n')[0]}`); process.exitCode = 2; });
}
