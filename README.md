# g-resolver Night Shift

Autonomous overnight engineering crew built on **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`) and **Sonar Tirion** (`tirion --prompt`).

## What the agents do

1. **Discover (`discover_issue`)**: Polls open issues from SonarQube Cloud, **PR Babysitter** (open GitHub PRs with failed CI checks), GitHub Issues, **Flaky Test Hunter** (reruns `NIGHT_SHIFT_TEST_CMD` `NIGHT_SHIFT_FLAKY_RUNS` times), **Dependency Night Watch** (`npm audit` / `npm outdated`), **Docs Drift Fixer** (flags undocumented exports, scripts, or env vars added in `HEAD`), or local `.night-shift/backlog.json` / `TODO`/`FIXME` comments, skipping items already handled in Omega `SqliteMemoryStore`.
2. **Triage Scout (`triage` agent)**: Recalls workspace memory and evaluates whether the issue can be safely fixed overnight, producing a scoped fix prompt.
3. **Tirion Worker (`apply_tirion_fix`)**: Checks out an isolated `night-shift/<issue>` branch (or the failing PR's branch for PR Babysitter) and invokes `tirion --prompt` headlessly.
4. **Gatekeeper (`verify_and_gate` + `reviewer` agent)**: Runs tests (`NIGHT_SHIFT_TEST_CMD`, requiring `N/N` consecutive passes for flaky-test fixes) and checks the SonarQube Quality Gate. Commits (and pushes PR fixes or opens a draft PR when enabled) **only** when checks pass; rolls back dirty edits otherwise.
5. **Morning Report (`runs/morning-report.md`)**: Logs every checkpointed step to `runs/events.jsonl` and `runs/night-shift.log` and writes an honest breakdown of resolved issues, PRs fixed, flaky tests stabilized, dependencies updated, docs updated, crash recoveries, and failures.

Every workflow superstep checkpoints synchronously to SQLite (`SqliteWorkflowRunStore`), so killing the process mid-run and restarting resumes from the last saved checkpoint without repeating completed steps.

## Setup

Requires **Node.js >= 22.18.0** (see `.nvmrc`) and [Tirion CLI](https://tirioncode.com).

```bash
nvm use
npm install
cp .env.example .env
```

Configure `OMEGA_MODEL` in `.env` (`echo` for zero-key smoke runs, `ollama:qwen2.5-coder:7b`, `openai:gpt-4o-mini`, `anthropic:claude-sonnet-4-6`, or `google:gemini-2.5-flash`).

## Run

```bash
npm test                                       # Run unit, integration, and SIGKILL recovery tests
npm run shift                                  # Start the 6-hour Night Shift loop (writes runs/)
node src/cli.js once                           # Run or resume a single cycle
npm run status                                 # Inspect SQLite runs and interrupted threads
npm run report                                 # Regenerate runs/morning-report.md
```

See `../Documents/NIGHT_SHIFT_GUIDE.md` for full SonarQube Cloud, Tirion, 6-hour run, and demo instructions.
