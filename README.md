# dora-metrics: a DORA skill for AI coding agents

Ask your coding agent **"how are we doing on DORA?"** and get your five DORA metrics from real data, rated against the DORA 2024 benchmarks, with every failed deployment explained and a CI gate if you want one.

Listed in [Agentic Awesome Skills](https://github.com/sickn33/agentic-awesome-skills/tree/main/skills/dora-metrics) after maintainer review.

Works with Claude Code and any agent that reads `SKILL.md` skills. The script is plain Node (18+), with zero dependencies, so it also runs on its own.

Real output, run against the deploys of [devopswithai.in](https://devopswithai.in) (AWS Amplify). It's a one-person site, so the levels are illustrative; the failure breakdown is the point:

```
DORA metrics: last 30 days, source: amplify
Deployments: 33 (33 succeeded)

  Deployment frequency         7.7 / week    [elite]
  Change lead time (median)    0 h           [elite]
  Change failure rate          18.2 %        [high]
  Failed deployment recovery   1.15 h        [high]
  Deployment rework rate       21.2 %        [not rated]

Target: high. All rated metrics meet it.

Change failures: went live, then needed recovery (6):
  2026-12-08 11:51  deploy 6: fixed by deploy 7 1.5h later: "fix(mobile): fix hero grid overflow on mobile and add converged pipeline output block", recovered in 1.63h
  2026-12-08 13:20  deploy 7: fixed by deploy 8 0.1h later: "fix(mobile): center pipeline stage pills independently of Framer Motion transform", recovered in 0.15h
  ...

Notes:
  - Lead time is near zero: commits are made at deploy time (or deployed from a working tree before committing). It measures commit-to-deploy, not idea-to-deploy.
```

The agent then reads the failures for a pattern: here, 5 of the 6 were front-end fixes (layout, nav, styling), which points at a missing visual check before deploy, such as a 375px mobile screenshot.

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
| Change failure rate | deploys that went live and then needed recovery (marked rolled back, or followed within 24h by a `fix`/`hotfix`/`revert` deploy), over successful deploys. Failed pipeline runs are listed separately: they never changed production | about 5% |
| Failed deployment recovery time | bad change going live to the end of the deploy that fixed it (median) | under an hour |
| Deployment rework rate | deploys that ship a `fix`/`hotfix`/`revert` commit | no published level |

Full benchmark table and rating rules: [`references/benchmarks.md`](skills/dora-metrics/references/benchmarks.md).

## Where deploys come from

| Source | Flag | Needs |
|---|---|---|
| GitHub Actions deploy workflow | `--source github --workflow deploy.yml` | `gh auth login` |
| AWS Amplify | `--source amplify --app <appId>` | aws CLI |
| Git release tags | `--source tags --pattern 'v*'` | nothing |
| Anything else (Jenkins, Argo CD, Vercel, a spreadsheet) | `--source file --file deploys.json` | a JSON export |

```bash
node skills/dora-metrics/scripts/dora.mjs --source github --workflow deploy.yml --days 30 --target high
node skills/dora-metrics/scripts/dora.mjs --source tags --json          # machine-readable
node skills/dora-metrics/scripts/dora.mjs ... --check                   # exit 1 if below --target (CI)
```

## How it works

1. **Load deploys** from the chosen source and keep `success`/`failure` runs inside the window.
2. **Attribute commits to deploys.** With a SHA on the deploy, `git rev-list prev..sha` gives the exact set. Without one, each commit goes to the first deploy that ended after it (15 min slack for commit-after-deploy habits). The report says which path was used.
3. **Lead time** = deploy end minus commit author time, per commit; the median is reported (means get wrecked by one stale branch).
4. **Failed build vs failed change.** A run whose build, test or deploy job failed never changed production, so it is listed as a *failed run* and kept out of the change failure rate. A *change failure* is a deploy that went live and then needed recovery: marked `rolled_back` / `remediated` in the records, or followed within `--rework-window` hours by a deploy that ships a `fix`/`hotfix`/`revert` commit. That rule catches "it deployed fine but broke something", which CI status never shows.
5. **Recovery** = when the bad change went live (end of its deploy) to the end of the next deploy that isn't itself a failure.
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

- Failure and rework detection reads commit subjects. Without `fix:` / `revert:` style messages ([Conventional Commits](https://www.conventionalcommits.org)), change failure rate is understated.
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
