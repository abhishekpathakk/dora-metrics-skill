# Benchmark: nodejs.org production, 2026-11-17 to 2026-12-17

A check of `dora.mjs` against a hand-built ground truth, on public data only.

- **Repository:** [nodejs/nodejs.org](https://github.com/nodejs/nodejs.org), the Node.js website
- **Deploy records:** GitHub Deployments API, environment `Production` (created by Vercel)
- **Window:** 30 days ending 2026-12-17T00:00:00Z
- **Data:** 42 production deployment records and 47 commits on `main`, snapshotted in [`raw/`](raw/)

Everything here is public GitHub data, read with read-only API calls and a history-only clone (`git clone --filter=blob:none --no-checkout`). No code from the repository was run, and nothing was posted to it.

## Ground truth, and how it was built

| Metric | Ground truth | How |
|---|---|---|
| Successful deploys | 34 (8 more failed) | Latest terminal status of each deployment record |
| Deployment frequency | 7.93 / week | 34 ÷ 30 × 7 |
| Change lead time (median) | 0.13 h | Separate script, not `dora.mjs`: for each of the 47 commits, the first successful deploy whose SHA contains it (`git merge-base --is-ancestor`). Range 0.01 to 11.22 h. All 47 shipped |
| Change failures | **1 of 34 (2.9%)** | Every `fix` commit in the window was read with its pull request; see the table below |
| Recovery time | **112.05 h** | Bad deploy live 2026-11-17 23:12:08Z, fix deploy live 2026-11-22 15:15:13Z |
| Failed runs | 8 | All on 2026-12-16 between 01:59 and 02:11 UTC: a Vercel install error, fixed by [#9400](https://github.com/nodejs/nodejs.org/pull/9400). Production was never changed |

### Every fix commit in the window, classified by hand

| Fix PR | What it fixed | Caused by the deploy before it? | Verdict |
|---|---|---|---|
| [#9334](https://github.com/nodejs/nodejs.org/pull/9334) | Docker pull command for alpha releases used a tag that doesn't exist | No. The previous deploy shipped only a blog post. The tag logic predates the window | Older defect |
| [#9337](https://github.com/nodejs/nodejs.org/pull/9337) | Chocolatey offered for alpha releases | No. Reported in [#9324](https://github.com/nodejs/nodejs.org/issues/9324) on 2026-11-09, before the window | Older defect |
| [#9331](https://github.com/nodejs/nodejs.org/pull/9331) | A CVE wrongly listed in three security release posts | No. The posts were published 2026-11-11; the previous deploy was a Playwright upgrade | Older defect |
| [#9342](https://github.com/nodejs/nodejs.org/pull/9342) | Switching OS picked the wrong install method | **Yes.** The PR says the bug came with [#9313](https://github.com/nodejs/nodejs.org/pull/9313), deployed 2026-11-17 23:12Z. Fixed 4.67 days later, outside a 24 h window | **Change failure** |
| [#9373](https://github.com/nodejs/nodejs.org/pull/9373) | React list keys used array indexes | No. A linter finding ([#9333](https://github.com/nodejs/nodejs.org/issues/9333)) after a dependency bump; not a user-facing failure | Not a failure |
| [#9388](https://github.com/nodejs/nodejs.org/pull/9388) | A "macOS Intel 64-bit Binary: _Coming soon_" line in v27 alpha release posts (Node.js 27 has no Intel build) | No. It edited the 0.0.0 to 0.2.0 posts. The 0.3.0 post shipped by the previous deploy had no such line (checked at `065b5431`) | Older defect |
| [#9389](https://github.com/nodejs/nodejs.org/pull/9389) | NavBar menu toggle not reachable by keyboard | No. Long-standing; the previous deploy bumped nvm | Older defect |
| [#9395](https://github.com/nodejs/nodejs.org/pull/9395) | Download archive listed macOS x64 for Node.js 27 | No. Long-standing; no file overlap with the previous deploy | Older defect |
| [#9397](https://github.com/nodejs/nodejs.org/pull/9397) | Modal close button had the wrong ARIA semantics | No. Long-standing | Older defect |
| [#9399](https://github.com/nodejs/nodejs.org/pull/9399) | Defensive guard against an empty `<pre>` | No. No reported failure | Not a failure |
| [#9400](https://github.com/nodejs/nodejs.org/pull/9400) | Vercel install failing | Pipeline failure: the 8 failed runs. Production was never changed | Failed runs, not a change failure |

Judgement calls: "change failure" here means a deploy that put a user-facing defect live and needed a fix. Accessibility and content fixes for defects that existed before the deploy are real defects, but not failures of that deploy.

## Results

| Metric | Ground truth | v1 (fix commit = failure) | v2 inferred | v2 with `--failures` |
|---|---|---|---|---|
| Deployment frequency | 7.93 / week | 7.93 ✅ | 7.93 ✅ | 7.93 ✅ |
| Change lead time | 0.13 h | 0.13 ✅ | 0.13 ✅ | 0.13 ✅ |
| Failed runs | 8 | 8 ✅ | 8 ✅ | 8 ✅ |
| Change failure rate | 2.9% | 23.5% ❌ | 0–29.4% (range contains the truth) | 2.9% ✅ |
| Recovery time | 112.05 h | 1.01 h ❌ | n/a (no confirmed failures) | 112.05 h ✅ |
| Change failures found | 1 | 8 flagged: 7 false, 1 missed | 0 confirmed, 10 to check, including the fix for the real regression (its PR names the cause) | 1 ✅ |
| Deployment rework rate | not ground-truthed | 32.4% | 32.4% | 32.4% |

Outputs: [`output/`](output/).

### What this showed

1. **Frequency, lead time and failed runs are reliable** from deploy records plus git history.
2. **Treating every `fix` commit as a failure of the deploy before it is wrong on this repo.** 7 of 8 flagged deploys were false: the fixes addressed older defects. The one real regression was missed, because its fix landed 4.67 days later. Recovery time was off by two orders of magnitude.
3. **What changed in v2:** fix commits are now *candidates to check*, not failures, and with no time limit, so a regression fixed days later still surfaces (here #9342, 2.2 days after the deploy before it). Only rollbacks, reverts and recorded remediation count automatically. The change failure rate is shown as a range until the team supplies its incident list with `--failures`; the skill tells the agent to read each candidate's pull request to build that list.
4. **Rework rate** still counts every deploy that ships a `fix` commit. On this repo that over-counts as well (it includes lint and accessibility fixes). It is reported, not rated, and was not ground-truthed here.

## Reproduce

```bash
git clone --filter=blob:none --no-checkout https://github.com/nodejs/nodejs.org.git
cd nodejs.org
node <path>/skills/dora-metrics/scripts/dora.mjs --source github-deployments \
  --repo nodejs/nodejs.org --environment Production \
  --until 2026-12-17T00:00:00Z --days 30 \
  [--failures <path>/benchmarks/nodejs-org-2026-11-17_2026-12-17/ground-truth-failures.json]
```

Deployment statuses can change after the snapshot (for example, old deploys being marked `inactive`). The script ignores `inactive`, but [`raw/`](raw/) holds the exact records used here.
