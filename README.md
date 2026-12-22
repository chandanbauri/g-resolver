# g-resolver Night Shift

Autonomous overnight engineering crew built on **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`) and **Sonar Tirion** (`tirion --prompt`).

## What the agents do

1. **Discover (`discover_issue`)**: Polls open issues from SonarQube Cloud, **PR Babysitter** (open GitHub PRs with failed CI check-runs), GitHub Issues, **Flaky Test Hunter** (reruns `NIGHT_SHIFT_TEST_CMD` `NIGHT_SHIFT_FLAKY_RUNS` times), **Dependency Night Watch** (`npm audit` / `npm outdated`), **Docs Drift Fixer** (flags undocumented exports, scripts, or env vars added in `HEAD`), or local `.night-shift/backlog.json` / `TODO`/`FIXME` comments, skipping items already handled in Omega `SqliteMemoryStore`.
2. **Triage Scout (`triage` agent)**: Recalls workspace memory via `recall_issue_history`, checks past outcomes, and decides whether the issue can be safely fixed overnight, producing a scoped fix brief.
3. **Tirion Worker (`apply_tirion_fix`)**: Checks out an isolated `night-shift/<issue>` branch (or the failing PR's head branch for PR Babysitter), grounds `tirion --prompt` with target source context, and runs one bounded repair retry if Tirion leaves the file unchanged or fails tests on attempt 1.
4. **Gatekeeper (`verify_and_gate` + `reviewer` agent)**: Runs tests (`NIGHT_SHIFT_TEST_CMD`, requiring `N/N` consecutive passes for flaky-test fixes) and checks the SonarQube Quality Gate. Commits (and pushes PR fixes or opens a draft PR when enabled) **only** when checks pass; rolls back dirty edits otherwise, then drafts an honest handover note.
5. **Morning Report (`runs/morning-report.md`)**: Logs every checkpointed step to `runs/events.jsonl` and `runs/night-shift.log` and writes an honest breakdown of resolved issues, PRs fixed, flaky tests stabilized, dependencies updated, docs updated, crash recoveries, and failures.

Every workflow superstep checkpoints synchronously to SQLite (`SqliteWorkflowRunStore`), so killing the process mid-run (`SIGKILL` / closing the terminal) and restarting resumes cleanly from the last saved checkpoint without repeating completed steps.

## AI Tools Used

- **Sonar Tirion** (`tirion` `0.5.0.983`): Headless coding worker (`--in-process --mode build --prompt`) used to edit target repositories during Night Shift cycles and to resolve SonarQube Cloud issue `sonar-AaKPYeOTgDY9Fuzk6ThS` on `main` (`314374d`).
- **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `^1.5.0`): Workflow DAG orchestration, synchronous SQLite checkpointing/resume, durable tool journaling, `Triage Scout` + `Gatekeeper Reviewer` agents, and `SqliteMemoryStore`.
- **Ollama (`qwen3.5:9b`)**: Local LLM runtime powering Omega agents and Tirion during the unattended 6-hour run.
- **Google Antigravity (Gemini)**: AI coding assistant used alongside Tirion to scaffold the harness, debug local model tool loops, and expand automated test coverage.

## Setup

Requires **Node.js >= 22.18.0** (see `.nvmrc`) and [Tirion CLI](https://tirioncode.com).

```bash
nvm use
npm install
cp .env.example .env
```

Configure `OMEGA_MODEL` in `.env` (`echo` for zero-key smoke runs, `ollama:qwen3.5:9b`, `openai:gpt-4o-mini`, `anthropic:claude-sonnet-4-6`, or `google:gemini-2.5-flash`). Set `TARGET_REPO` to target another local git repository, or leave unset to target `night-shift` itself.

## Run

```bash
npm test                                       # Run 13 unit, integration, and SIGKILL recovery tests
npm run shift                                  # Start the 6-hour Night Shift loop (writes runs/)
node src/cli.js once                           # Run or resume a single cycle
npm run status                                 # Inspect SQLite runs and interrupted threads
npm run report                                 # Regenerate runs/morning-report.md
```

## Run Artifacts (6-Hour Shift)

- [runs/night-shift.log](runs/night-shift.log) / [runs/events.jsonl](runs/events.jsonl) — Timestamped 6-hour unattended run log (`2026-12-20T12:17:44.375Z` → `2026-12-20T18:17:44.410Z`, `62` shift cycles; `65` total recorded cycles).
- [runs/morning-report.md](runs/morning-report.md) — Generated Morning Report (`15` resolved & gated, `1` honest failure `local-src-array-js-11`).

See `../Documents/NIGHT_SHIFT_GUIDE.md` for full SonarQube Cloud, Tirion, 6-hour run, and demo instructions.
