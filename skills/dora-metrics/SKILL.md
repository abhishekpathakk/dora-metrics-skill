---
name: dora-metrics
description: Measure a repo's five DORA metrics (deployment frequency, change lead time, change failure rate, failed deployment recovery time, deployment rework rate) from git and real deploy records, rate them against the DORA 2024 levels, explain the failures, and keep architecture docs, ADRs and runbooks current. Use when the user says "dora", "dora metrics", "delivery metrics", "how often do we deploy", "how are we doing on delivery", "change failure rate", "lead time", "MTTR", "add a DORA check to CI", "write an ADR", "runbook", or "update the docs" for a delivery change.
---

# DORA metrics and living docs

Measure delivery from real data, compare it with the DORA benchmarks, explain what failed and why, and keep the docs that describe how the system ships true to the code.

## 1. Find the deploy records

The script needs to know what counts as a deploy. Work it out from the repo, ask only if it can't be found:

| Repo shows | Use |
|---|---|
| Deployments listed on GitHub (Vercel, Netlify, or CD that records them: check `gh api repos/{owner}/{repo}/environments`) | `--source github-deployments --environment <name>`, case-sensitive, often `Production` (needs `gh auth login`). Prefer this: they are real production records |
| `.github/workflows/*` with a deploy job | `--source github --workflow <file>.yml` (needs `gh auth login`) |
| `amplify.yml`, or `aws amplify` in scripts | `--source amplify --app <appId>` (needs the aws CLI) |
| Release tags like `v1.2.0` | `--source tags --pattern 'v*'` |
| Anything else (Jenkins, Argo, a spreadsheet) | export deploys to JSON and use `--source file --file deploys.json` |

JSON format for `file`: `[{"id": "42", "status": "success" | "failure" | "rolled_back", "start": "<ISO time>", "end": "<ISO time>", "sha": "<optional commit>"}]`. `failure` = the run failed and production did not change; `rolled_back` = it went live and then needed recovery. With `sha` the script maps commits exactly; without it, by time.

## 2. Run it

```
node <this skill>/scripts/dora.mjs --source <src> [options] --days 30 --target high
```

Useful options: `--json` (for further analysis), `--check` (exit 1 when any rated metric is below `--target`, for CI), `--failures <file>` (the team's confirmed change failures: exact mode), `--until <ISO>` (fixed window), `--rework-window 24`, `--repo-dir <path>`. `--help` lists everything.

Ask whether the team keeps an incident or rollback list. If it does, turn it into `--failures` JSON (`[{"sha": "<commit that broke prod>", "fixed_by": "<fix commit>", "reason": "..."}]`): that is the only way to get an exact change failure rate and recovery time.

## 3. Report

Give the user, in this order:

1. **The table** the script prints: value and level for each metric. Quote its numbers; never estimate, round up or fill in an `n/a`.
2. **Against the benchmark**: which metrics meet `--target` and which fall short, using `references/benchmarks.md`. Say rework rate has no official level.
3. **The failures**, in three groups that must not be mixed:
   - *Change failures* (confirmed by rollback, revert, records or `--failures`): went live and then needed recovery. Give the fixing commit and the recovery time.
   - *Possible change failures* (the next deploy shipped a `fix` commit, however much later; the report shows the gap): **check each one before counting it.** Read the fix's pull request and the commits the flagged deploy shipped (`gh pr view <n>`, `git show --stat <sha>`). It is a change failure only if that deploy introduced the defect. If the defect was older, it is not a failure of that deploy. If the regression came from an earlier deploy, that earlier deploy is the failure. On nodejs.org, 7 of 8 candidates were older defects and the real regression was fixed 4.7 days later. Then rerun with `--failures` listing the ones you confirmed, and report that exact number, saying it rests on your reading of the PRs.
   - Fixes and reverts scoped `ci`, `build`, `test`, `docs` or `lint` are ignored by the script: they change the pipeline, not production. If the team doesn't use scopes, check reverts of pipeline files by hand.
   - *Failed runs* (build, test or deploy job failed): never changed production. List them as pipeline health, not in the change failure rate. Then group them: same area of code, same kind of mistake, deployed in a hurry. The pattern is worth more than the count.
4. **The caveats the script printed** (time-matched commits, near-zero lead time, commits not deployed yet). Explain each in one line.
5. **One to three concrete improvements**, each tied to a number above (for example: "4 of 6 failures were mobile layout fixes within 2 hours: add a 375px screenshot check before deploy").

Rules:
- Without `--failures`, the change failure rate is a range (confirmed to confirmed plus candidates). Never report the upper bound as the rate. Never report 0% as "no failures" when the report says the rate is unknown.
- Small teams and solo projects swing wildly on a few deploys. With fewer than 10 deploys in the window, say the levels are not meaningful yet.
- Never use the metrics to rank people. They describe the system.

## 4. Add a CI gate (when asked)

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- run: node .claude/skills/dora-metrics/scripts/dora.mjs --source github --workflow deploy.yml --target medium --check
  env:
    GH_TOKEN: ${{ github.token }}
```

Start the gate one level below the current rating so it catches regressions without blocking on day one.

## 5. Living docs

When a change alters how the system is built, shipped or run, update the matching doc in the same change:

| Change | Doc |
|---|---|
| Route, service, or component added or removed | `docs/architecture.md`: one Mermaid diagram plus a component list |
| Build, hosting, deploy script, infra config | `docs/architecture.md` and `docs/runbooks/deploy.md` |
| A choice between real alternatives | new `docs/adr/NNNN-title.md`: Context, Decision, Alternatives, Consequences, Status, date. Supersede, never rewrite, an accepted ADR |
| A manual operational task (rollback, rotation, DNS) | `docs/runbooks/<task>.md`: when, exact commands, how to verify, how to roll back |
| HTTP API change | OpenAPI file or `docs/api/<service>.md` |

Every command in a runbook must come from a script or config that exists; check each path a doc names. Create `docs/` folders only when the first doc needs them. To audit, map `git diff --name-only <last release>..HEAD` against this table and list stale docs with a proposed fix before editing.
