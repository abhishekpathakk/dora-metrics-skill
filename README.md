# dora-metrics: a DORA skill for AI coding agents

Ask your coding agent **"how are we doing on DORA?"** and get your five DORA metrics from real data, rated against the DORA 2024 benchmarks, with every failed deployment explained and a CI gate if you want one.

Listed in [Agentic Awesome Skills](https://github.com/sickn33/agentic-awesome-skills/tree/main/skills/dora-metrics) after maintainer review. Checked against a hand-built ground truth on 30 days of [nodejs.org production deploys](benchmarks/nodejs-org-2026-11-17_2026-12-17/): frequency, lead time and failed runs matched exactly; the change failure rule was rewritten because of what that check found.

Works with Claude Code and any agent that reads `SKILL.md` skills. The script is plain Node (18+), with zero dependencies, so it also runs on its own.

Real output, run against the deploys of [devopswithai.in](https://devopswithai.in) (AWS Amplify). It's a one-person site, so the levels are illustrative:

```
DORA metrics: last 30 days, source: amplify
Deployments: 33 (33 succeeded)

  Deployment frequency         7.7 / week    [elite]
  Change lead time (median)    0 h           [elite]
  Change failure rate          0–21.2 %      [elite…medium]
  Failed deployment recovery   n/a           [no confirmed failures]
  Deployment rework rate       21.2 %        [not rated]

  Change failures from: rollbacks, reverts and fix commits

Possible change failures: check each one (7):
  2026-12-08 11:51  deploy 6: next deploy 7 (1.5h later) ships "fix(mobile): fix hero grid overflow on mobile and add converged pipeline output block"
  2026-12-08 13:20  deploy 7: next deploy 8 (0.1h later) ships "fix(mobile): center pipeline stage pills independently of Framer Motion transform"
  ...
```

The range is deliberate. A revert proves the deploy before it failed. A `fix` commit doesn't: on nodejs.org, 7 of 8 such fixes were for defects older than the deploy before them. So fixes are listed for a human (or the agent, reading the PRs) to check, and `--failures` takes the confirmed list for an exact number.

## Install

With the [skills CLI](https://github.com/vercel-labs/skills):

```bash
npx skills add abhishekpathakk/dora-metrics-skill
```

Or by hand, for Claude Code:

```bash
git clone https://github.com/abhishekpathakk/dora-metrics-skill
cp -r dora-metrics-skill/skills/dora-metrics ~/.claude/skills/          # every project
# or: cp -r dora-metrics-skill/skills/dora-metrics .claude/skills/      # this project only
```

Then ask your agent: *"dora metrics for the last 30 days"*, *"why did our deploys fail this month?"* or *"add a DORA check to CI"*.

## What it measures

| Metric | How it is computed | Elite (DORA 2024) |
|---|---|---|
| Deployment frequency | successful deploys per week | on demand, several a day |
| Change lead time | commit time to the end of the deploy that shipped it (median) | under a day |
| Change failure rate | deploys that went live and then needed recovery, over successful deploys. Confirmed by a rollback, a revert, recorded remediation, or your `--failures` list. A following `fix` commit only makes it a candidate, so without `--failures` you get a range. Failed pipeline runs are listed separately: they never changed production | about 5% |
| Failed deployment recovery time | bad change going live to the end of the deploy that fixed it (median of confirmed failures) | under an hour |
| Deployment rework rate | deploys that ship a `fix`/`hotfix`/`revert` commit | no published level |

Full benchmark table and rating rules: [`references/benchmarks.md`](skills/dora-metrics/references/benchmarks.md).

## Where deploys come from

| Source | Flag | Needs |
|---|---|---|
| GitHub Deployments (Vercel, Netlify, custom CD that records deployments) | `--source github-deployments --environment Production` | `gh auth login` |
| GitHub Actions deploy workflow | `--source github --workflow deploy.yml` | `gh auth login` |
| AWS Amplify | `--source amplify --app <appId>` | aws CLI |
| Git release tags | `--source tags --pattern 'v*'` | nothing |
| Anything else (Jenkins, Argo CD, a spreadsheet) | `--source file --file deploys.json` | a JSON export |

```bash
node skills/dora-metrics/scripts/dora.mjs --source github --workflow deploy.yml --days 30 --target high
node skills/dora-metrics/scripts/dora.mjs --source tags --json          # machine-readable
node skills/dora-metrics/scripts/dora.mjs ... --check                   # exit 1 if below --target (CI)
node skills/dora-metrics/scripts/dora.mjs ... --failures incidents.json  # exact change failure rate from your incident list
node skills/dora-metrics/scripts/dora.mjs ... --until 2026-12-17T00:00:00Z  # fixed window, reproducible
```

## How it works

1. **Load deploys** from the chosen source and keep `success`/`failure` runs inside the window.
2. **Attribute commits to deploys.** With a SHA on the deploy, `git rev-list prev..sha` gives the exact set. Without one, each commit goes to the first deploy that ended after it (15 min slack for commit-after-deploy habits). The report says which path was used.
3. **Lead time** = deploy end minus commit author time, per commit; the median is reported (means get wrecked by one stale branch).
4. **Failed build vs failed change.** A run whose build, test or deploy job failed never changed production, so it is listed as a *failed run* and kept out of the change failure rate. A *change failure* is a deploy that went live and then needed recovery. It is **confirmed** by a recorded rollback or remediation, a redeploy of an older commit (GitHub Deployments), a revert, or your `--failures` list. A git-style `Revert "<subject>"` names the commit it undoes, so the deploy that shipped that commit is the failure, however long ago; a revert without a quoted subject confirms the deploy right before it, within `--rework-window` hours. A `fix`/`hotfix` commit in the next deploy, at any distance, only makes it a **candidate**: the fix may be for an older defect. Fixes and reverts scoped `ci`, `build`, `test`, `docs` or `lint` (for example `revert(ci): ...`) are ignored: they change the pipeline, not production.
5. **Recovery** = when the bad change went live (end of its deploy) to the end of the deploy that fixed it: the `fixed_by` commit from `--failures`, else the next deploy that isn't itself a failure.
6. **Rate** each metric against the DORA 2024 levels and compare with `--target`.

The maths lives in one pure function, `compute()`, which is unit-tested with fixed fixtures; the shell-outs (`git`, `gh`, `aws`) stay at the edges.

## Use it as a CI gate

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- run: node .claude/skills/dora-metrics/scripts/dora.mjs --source github --workflow deploy.yml --target medium --check
  env:
    GH_TOKEN: ${{ github.token }}
```

## Honest limits

- Without `--failures`, the change failure rate is a range, not a number. Commit messages can't tell a regression from a fix for an older bug ([benchmark](benchmarks/nodejs-org-2026-11-17_2026-12-17/)). With no reverts, rollbacks or `fix:` commits at all, the rate is unknown rather than zero, and the report says so.
- Rework rate counts every deploy that ships a `fix`/`hotfix`/`revert` commit, so it over-counts lint and accessibility fixes. It is reported, not rated.
- When deploy records have no commit SHA, commits are matched to deploys by time. The report says so.
- Under 10 deploys in the window, the levels are noise. The report says that too.
- DORA metrics describe a delivery system. Don't use them to rank people.

The skill also keeps living docs (architecture diagram, ADRs, runbooks, API docs) in step with the changes that make them stale. See [`SKILL.md`](skills/dora-metrics/SKILL.md).

## Development

```bash
node --test tests/*.test.mjs
```

## Author

Built by **Abhishek Pathak**, DevOps and cloud consultant at **[DevOpsWithAI](https://devopswithai.in)**: CI/CD, Kubernetes, cloud cost and legacy modernization for teams, plus live DevOps and cloud training. Want help moving these numbers? [Get in touch](https://devopswithai.in/#contact).

Issues and pull requests welcome. MIT licensed.
