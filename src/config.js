import { existsSync } from "node:fs";
import path from "node:path";

/** Parse a command line like "npm test" into [bin, args] without invoking a shell. */
export function splitCommandArgs(raw) {
  const tokens = [];
  let current = "";
  let quote = null;

  for (const ch of raw.trim()) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }

  if (quote) {
    throw new Error(`Unterminated quote in command: ${raw}`);
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    throw new Error("Command cannot be empty");
  }
  return { command: tokens[0], args: tokens.slice(1) };
}

function parsePositiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Load .env when present and resolve normalized Night Shift runtime configuration. */
export function loadConfig(options = {}) {
  const projectDir = path.resolve(options.projectDir ?? process.cwd());
  const envFile = path.join(projectDir, ".env");
  if (!options.env && process.env.NIGHT_SHIFT_NO_ENV_FILE !== "true" && existsSync(envFile) && typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envFile);
  }

  const env = options.env ?? process.env;
  const targetRepo = path.resolve(options.targetRepo ?? (env.TARGET_REPO || projectDir));
  const stateDir = path.resolve(env.NIGHT_SHIFT_STATE_DIR || path.join(projectDir, ".night-shift"));
  const runsDir = path.resolve(env.NIGHT_SHIFT_RUNS_DIR || path.join(projectDir, "runs"));

  return {
    projectDir,
    targetRepo,
    workspaceId: env.NIGHT_SHIFT_WORKSPACE_ID || path.basename(targetRepo) || "night-shift",
    stateDir,
    runsDir,
    runsDbPath: path.join(stateDir, "runs.db"),
    memoryDbPath: path.join(stateDir, "memory.db"),
    journalDbPath: path.join(stateDir, "journal.db"),
    modelSpec: (env.OMEGA_MODEL || "echo").trim(),
    tirionBin: (env.TIRION_BIN || "tirion").trim(),
    tirionTimeoutMs: parsePositiveNumber(env.TIRION_TIMEOUT_MS, 300_000),
    testCmd: splitCommandArgs(env.NIGHT_SHIFT_TEST_CMD || "npm test"),
    sonar: {
      hostUrl: (() => {
      const url = env.SONAR_HOST_URL || "https://sonarcloud.io";
      // Remove trailing slashes without regex backtracking
      let result = url;
      while (result.endsWith("/")) {
        result = result.slice(0, -1);
      }
      return result;
    })(),
      projectKey: env.SONAR_PROJECT_KEY?.trim() || "",
      organization: env.SONAR_ORGANIZATION?.trim() || "",
      token: env.SONAR_TOKEN?.trim() || "",
    },
    github: {
      repo: env.GITHUB_REPO?.trim() || "",
      token: env.GITHUB_TOKEN?.trim() || "",
      openPr: env.NIGHT_SHIFT_OPEN_PR === "true",
    },
    flaky: {
      runs: parseNonNegativeInt(options.flakyRuns ?? env.NIGHT_SHIFT_FLAKY_RUNS, 3),
    },
    docsDrift: {
      enabled: (options.docsDrift ?? env.NIGHT_SHIFT_DOCS_DRIFT) !== "false",
    },
    depsWatch: {
      enabled: (options.depsWatch ?? env.NIGHT_SHIFT_DEPS_WATCH) !== "false",
    },
    prBabysitter: {
      enabled: (options.prBabysitter ?? env.NIGHT_SHIFT_PR_BABYSITTER) !== "false",
      pushFixes: (options.pushPrFixes ?? env.NIGHT_SHIFT_PUSH_PR_FIXES) === "true",
    },
    shift: {
      hours: parsePositiveNumber(options.hours ?? env.NIGHT_SHIFT_HOURS, 6),
      intervalMs: parsePositiveNumber(options.intervalMs ?? env.NIGHT_SHIFT_INTERVAL_MS, 300_000),
      dryRun: options.dryRun ?? env.NIGHT_SHIFT_DRY_RUN === "true",
      scanLocal: env.NIGHT_SHIFT_SCAN_LOCAL !== "false",
      maxCycles: options.maxCycles ?? null,
    },
    webhookUrl: env.MORNING_REPORT_WEBHOOK_URL?.trim() || "",
    env,
  };
}
