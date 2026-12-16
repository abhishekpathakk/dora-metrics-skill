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
| `.github/workflows/*` with a deploy job | `--source github --workflow <file>.yml` (needs `gh auth login`) |
| `amplify.yml`, or `aws amplify` in scripts | `--source amplify --app <appId>` (needs the aws CLI) |
| Release tags like `v1.2.0` | `--source tags --pattern 'v*'` |
| Anything else (Jenkins, Argo, Vercel, a spreadsheet) | export deploys to JSON and use `--source file --file deploys.json` |

JSON format for `file`: `[{"id": "42", "status": "success" | "failure" | "rolled_back", "start": "<ISO time>", "end": "<ISO time>", "sha": "<optional commit>"}]`. `failure` = the run failed and production did not change; `rolled_back` = it went live and then needed recovery. With `sha` the script maps commits exactly; without it, by time.

## 2. Run it

```
node <this skill>/scripts/dora.mjs --source <src> [options] --days 30 --target high
```

Useful options: `--json` (for further analysis), `--check` (exit 1 when any rated metric is below `--target`, for CI), `--rework-window 24` (hours after a deploy in which a fix/hotfix/revert deploy marks it failed), `--repo-dir <path>`. `--help` lists everything.

## 3. Report

Give the user, in this order:

1. **The table** the script prints: value and level for each metric. Quote its numbers; never estimate, round up or fill in an `n/a`.
2. **Against the benchmark**: which metrics meet `--target` and which fall short, using `references/benchmarks.md`. Say rework rate has no official level.
3. **The failures**, in two groups that must not be mixed. *Change failures* went live and then needed recovery: give the commit that fixed it and the recovery time. *Failed runs* (build, test or deploy job failed) never changed production: list them as pipeline health, not in the change failure rate. Then group them: same area of code, same kind of mistake, deployed in a hurry. The pattern is worth more than the count.
4. **The caveats the script printed** (time-matched commits, near-zero lead time, commits not deployed yet). Explain each in one line.
5. **One to three concrete improvements**, each tied to a number above (for example: "4 of 6 failures were mobile layout fixes within 2 hours: add a 375px screenshot check before deploy").

Rules:
- Failure detection relies on commit subjects starting with `fix`, `hotfix` or `revert`. If the repo doesn't use these, say the change failure rate is likely understated, and suggest Conventional Commits or a deploy JSON with real statuses.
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
