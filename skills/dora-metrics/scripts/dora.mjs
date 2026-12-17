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
  github-deployments   GitHub Deployments API records, e.g. from Vercel or Netlify (needs gh)
           --environment Production  [--repo owner/name]   (environment names are case-sensitive)
  github   GitHub Actions runs of your deploy workflow (needs the gh CLI, logged in)
           --workflow deploy.yml  [--repo owner/name]  [--branch main]
  amplify  AWS Amplify jobs (needs the aws CLI)
           --app <appId>  [--branch main]  [--region us-east-1]
  tags     every git tag matching --pattern (default "v*") counts as a successful deploy
  file     a JSON file of deploys: [{ "id", "status": "success"|"failure", "start", "end", "sha"? }]
           --file deploys.json

Options:
  --days N             window to measure (default 30)
  --until ISO          end of the window (default now); fixes the window for reproducible runs
  --rework-window H    a revert that doesn't name its commit confirms the deploy before it only within this many hours (default 24)
  --failures FILE      your known change failures (exact mode, nothing inferred from commit messages):
                       [{ "sha": "<commit that broke prod>", "fixed_by": "<fix commit>", "reason": "..." }]
                       or { "deploy": "<deploy id>" }, or plain ids / SHAs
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

// GitHub Deployments API: real production deploy records (Vercel, Netlify, custom CD).
// The latest terminal status decides the outcome. "inactive" is NOT a rollback: GitHub sets it
// automatically when a newer deploy succeeds. A rollback is a deploy of a commit that was
// already deployed earlier while a different commit is live: the deploy it replaced is marked remediated.
export function deploymentsToRecords(deployments) {
  const recs = deployments.map((x) => {
    const terminal = (x.statuses || []).filter((st) => ['success', 'failure', 'error'].includes(st.state))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const last = terminal[terminal.length - 1];
    if (!last) return null; // still pending, or no outcome recorded
    return { id: String(x.id), status: last.state === 'success' ? 'success' : 'failure', start: Date.parse(x.created_at), end: Date.parse(last.created_at), sha: x.sha };
  }).filter(Boolean).sort((a, b) => a.start - b.start);
  const seen = new Set();
  let live = null;
  for (const r of recs) {
    if (r.status !== 'success') continue;
    if (live && r.sha !== live.sha && seen.has(r.sha)) { live.remediated = true; r.rollback = true; }
    seen.add(r.sha);
    live = r;
  }
  return recs;
}

function fromGithubDeployments(o, since) {
  const repo = o.repo || sh('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], o.repoDir).trim();
  const env = o.environment || 'production';
  // newest first: stop paging once a page reaches past the window (big repos have thousands of deploys)
  const deps = [];
  for (let page = 1; page <= 50; page++) {
    const batch = JSON.parse(sh('gh', ['api', `repos/${repo}/deployments?environment=${encodeURIComponent(env)}&per_page=100&page=${page}`], o.repoDir));
    deps.push(...batch.filter((x) => Date.parse(x.created_at) >= since));
    if (batch.length < 100 || batch.some((x) => Date.parse(x.created_at) < since)) break;
  }
  for (const x of deps) {
    x.statuses = JSON.parse(sh('gh', ['api', '--paginate', '--slurp', `repos/${repo}/deployments/${x.id}/statuses?per_page=100`], o.repoDir)).flat();
  }
  return deploymentsToRecords(deps);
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
  if (o.environment) return 'github-deployments';
  if (o.workflow) return 'github';
  if (o.app) return 'amplify';
  return 'tags';
}

export function loadDeploys(o, since) {
  const src = detectSource(o);
  const fn = { github: fromGithub, 'github-deployments': fromGithubDeployments, amplify: fromAmplify, tags: fromTags, file: fromFile }[src];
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
const isRevert = (s) => /^revert\b|^Revert "/i.test(s);
// Conventional-commit scopes that change the pipeline, tests or docs, not what runs in production:
// "revert(ci): ..." or "fix(test): ..." is not evidence that a deploy broke production.
const nonProd = (s) => /^(fix|hotfix|revert)\((ci|cd|build|test|tests|e2e|docs|lint|deps-dev)\)!?:/i.test(s);
const fmtGap = (ms) => (ms < 2 * DAY ? `${(ms / HOUR).toFixed(1)}h` : `${(ms / DAY).toFixed(1)} days`);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function compute({ deploys, commits, since, now = Date.now(), reworkWindowHours = 24, revList, knownFailures }) {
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
    d.rework = d.rollback || d.commits.some((c) => isRework(c.subject));
  }
  if (usedTime) notes.push('Some deploys have no commit SHA, so their commits were matched by time (first deploy that ended after the commit, 15 min slack).');

  // A failed run (build, test or deploy job) never changed production: it is a pipeline
  // failure, reported but NOT a change failure.
  const failedRuns = all.filter((d) => d.status === 'failure').map((d) => ({ id: d.id, at: new Date(d.start).toISOString() }));
  const window = reworkWindowHours * HOUR;
  const confirmed = new Map(); // deploy -> { reason, fixedBy? }
  const candidates = new Map();
  const shippedBy = (sha) => ok.find((d) => d.sha === sha || (d.sha && sha && d.sha.startsWith(sha)) || d.commits.some((c) => c.sha.startsWith(sha)));

  if (knownFailures) {
    // Exact mode: the team's own incident list decides. Nothing is inferred from commit messages.
    for (const k of knownFailures) {
      const d = ok.find((x) => x.id === String(k.deploy)) || (k.sha && shippedBy(k.sha));
      if (!d) { notes.push(`Known failure ${k.deploy ?? k.sha} matched no successful deploy in the window.`); continue; }
      const fixedBy = k.fixed_by ? shippedBy(k.fixed_by) : null;
      confirmed.set(d, { reason: k.reason ? `known failure: ${k.reason}` : 'listed in --failures', fixedBy });
    }
  } else {
    // Confirmed: recorded rollbacks / remediation, a redeploy of an older commit, or a revert.
    //   A git-style revert ('Revert "<subject>"') names the commit it undoes: the deploy that shipped
    //   that commit is the failure, however long ago. Other reverts confirm the deploy right before
    //   them, if it was within the rework window.
    // Candidate: the next deploy ships a fix/hotfix commit, at any distance. The fix may address an
    //   older defect, so it is reported for checking, not counted. (Measured on nodejs.org: 7 of 8
    //   such fixes were for older defects, and the real regression was fixed 4.7 days later.)
    ok.forEach((d, i) => { if (d.remediated) confirmed.set(d, { reason: ok[i + 1] && ok[i + 1].rollback ? `rolled back by deploy ${ok[i + 1].id}` : 'marked rolled back / remediated in the deploy records', fixedBy: ok[i + 1] }); });
    ok.forEach((e, i) => {
      for (const c of e.commits.filter((x) => isRevert(x.subject) && !nonProd(x.subject))) {
        const quoted = c.subject.match(/^Revert "(.+)"/);
        const original = quoted && commits.find((x) => x.subject === quoted[1] && x.at <= c.at);
        const bad = original ? ok.find((d) => d.commits.some((x) => x.sha === original.sha)) : (ok[i - 1] && e.start - ok[i - 1].end <= window ? ok[i - 1] : null);
        if (bad && bad !== e && !confirmed.has(bad)) confirmed.set(bad, { reason: `reverted by deploy ${e.id}: "${c.subject}"`, fixedBy: e });
      }
    });
    ok.forEach((d, i) => {
      const next = ok[i + 1];
      if (confirmed.has(d) || !next) return;
      const fix = next.commits.find((c) => isRework(c.subject) && !isRevert(c.subject) && !nonProd(c.subject));
      if (fix) candidates.set(d, { reason: `next deploy ${next.id} (${fmtGap(next.start - d.end)} later) ships "${fix.subject}"`, fixedBy: next });
    });
  }

  // recovery: from the moment the bad change went live to the end of the deploy that fixed it
  // (the named fix, else the next deploy that is not itself a failure)
  const toList = (m) => [...m].sort((a, b) => a[0].start - b[0].start).map(([d, { reason, fixedBy }]) => {
    const fix = fixedBy || ok.find((e) => e.start > d.start && !m.has(e));
    return { id: d.id, at: new Date(d.end).toISOString(), reason, recovered_in_hours: fix ? round((fix.end - d.end) / HOUR, 2) : null };
  });
  const failureList = toList(confirmed);
  const candidateList = toList(candidates);
  if (candidateList.length) notes.push(`${candidateList.length} deploys were followed by a fix commit. Each may be a change failure, or a fix for an older defect: check them. The change failure rate is shown as a range; pass --failures with your incident list for an exact number.`);
  if (!knownFailures && !confirmed.size && !candidates.size && ok.length) notes.push('No rollbacks, reverts or fix commits were found. If your team does not use these words or records, the change failure rate is unknown, not zero: pass --failures.');

  const leads = ok.flatMap((d) => d.commits.filter((c) => c.at >= since).map((c) => Math.max(0, d.end - c.at) / HOUR));
  const unshipped = commits.filter((c) => c.at >= since && !shipped.has(c.sha));
  const leadMedian = median(leads);
  if (leadMedian !== null && leadMedian < 0.1) notes.push('Lead time is near zero: commits are made at deploy time (or deployed from a working tree before committing). It measures commit-to-deploy, not idea-to-deploy.');

  if (all.length && all.length < 10) notes.push(`Only ${all.length} deploys in the window: levels are not meaningful yet. Widen --days.`);

  const metrics = {
    deployment_frequency_per_week: all.length ? round((ok.length / days) * 7, 2) : null,
    change_lead_time_hours: leadMedian === null ? null : round(leadMedian, 2),
    change_failure_rate_pct: ok.length ? round((confirmed.size / ok.length) * 100, 1) : null,
    change_failure_rate_upper_pct: ok.length && !knownFailures ? round(((confirmed.size + candidates.size) / ok.length) * 100, 1) : null,
    failed_deployment_recovery_hours: median(failureList.map((f) => f.recovered_in_hours).filter((x) => x !== null)),
    deployment_rework_rate_pct: ok.length ? round((ok.filter((d) => d.rework).length / ok.length) * 100, 1) : null,
  };
  if (metrics.failed_deployment_recovery_hours !== null) metrics.failed_deployment_recovery_hours = round(metrics.failed_deployment_recovery_hours, 2);

  return {
    window_days: round(days, 1),
    deployments: all.length,
    successful_deployments: ok.length,
    metrics,
    levels: { ...rate(metrics), ...(metrics.change_failure_rate_upper_pct !== null && metrics.change_failure_rate_upper_pct !== metrics.change_failure_rate_pct ? { change_failure_rate_upper: rate({ ...metrics, change_failure_rate_pct: metrics.change_failure_rate_upper_pct }).change_failure_rate } : {}) },
    failures: failureList,
    failure_candidates: candidateList,
    failure_source: knownFailures ? 'known failures list' : 'rollbacks, reverts and fix commits',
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
  // --check gates on measured values; the upper bound of an inferred range is advice, not a verdict
  return Object.entries(levels).filter(([k, v]) => !k.endsWith('_upper') && TIERS.indexOf(v) > t).map(([k]) => k);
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
    lv.change_failure_rate_upper
      ? ['Change failure rate', `${m.change_failure_rate_pct}–${m.change_failure_rate_upper_pct} %`, `[${lv.change_failure_rate}…${lv.change_failure_rate_upper}]`]
      : ['Change failure rate', show(m.change_failure_rate_pct, ' %'), tag('change_failure_rate')],
    ['Failed deployment recovery', show(m.failed_deployment_recovery_hours, ' h'), m.failed_deployment_recovery_hours === null ? '[no confirmed failures]' : tag('failed_deployment_recovery')],
    ['Deployment rework rate', show(m.deployment_rework_rate_pct, ' %'), '[not rated]'],
  ];
  console.log(`\nDORA metrics: last ${r.window_days} days, source: ${source}`);
  console.log(`Deployments: ${r.deployments} (${r.successful_deployments} succeeded)\n`);
  for (const [a, b, c] of rows) console.log(`  ${a.padEnd(29)}${b.padEnd(14)}${c}`);
  console.log(`\n  Change failures from: ${r.failure_source}`);
  const below = belowTarget(lv, o.target);
  if (!r.deployments) { console.log('\nNo deploys found in this window. Check --source and its options (see --help).\n'); return; }
  console.log(`\nTarget: ${o.target}. ${below.length ? `Below target: ${below.join(', ')}` : 'All rated metrics meet it.'}`);
  if (r.failures.length) {
    console.log(`\nChange failures: went live, then needed recovery (${r.failures.length}):`);
    for (const f of r.failures) console.log(`  ${f.at.slice(0, 16).replace('T', ' ')}  deploy ${f.id}: ${f.reason}${f.recovered_in_hours === null ? ' (not yet recovered)' : `, recovered in ${f.recovered_in_hours}h`}`);
  }
  if (r.failure_candidates.length) {
    console.log(`\nPossible change failures: check each one (${r.failure_candidates.length}):`);
    for (const f of r.failure_candidates) console.log(`  ${f.at.slice(0, 16).replace('T', ' ')}  deploy ${f.id}: ${f.reason}`);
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
  const now = o.until ? Date.parse(o.until) : Date.now();
  if (Number.isNaN(now)) throw new Error('--until must be an ISO date, e.g. 2026-12-16T00:00:00Z');
  const since = now - o.days * DAY;
  const { source, deploys } = loadDeploys(o, since);
  const commits = loadCommits(o, since);
  const revList = (from, to) => {
    try { return sh('git', ['rev-list', from ? `${from}..${to}` : to, `--since=${new Date(since - 90 * DAY).toISOString()}`], o.repoDir).trim().split('\n').filter(Boolean); } catch { return []; }
  };
  let knownFailures;
  if (o.failures) {
    // a plain string may be a deploy id or a commit SHA (numeric ids look like hex): try the id first, then the SHA
    knownFailures = JSON.parse(readFileSync(o.failures, 'utf8')).map((k) => (typeof k === 'string' || typeof k === 'number' ? { deploy: String(k), sha: String(k) } : k));
  }
  const r = compute({ deploys, commits, since, now, reworkWindowHours: o.reworkWindow, revList, knownFailures });
  r.target = o.target;
  r.below_target = belowTarget(r.levels, o.target);
  if (o.json) console.log(JSON.stringify({ source, ...r }, null, 2));
  else print(r, o, source);
  if (o.check && r.below_target.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((e) => { console.error(`dora: ${e.message.split('\n')[0]}`); process.exitCode = 2; });
}
