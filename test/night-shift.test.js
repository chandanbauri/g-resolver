import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, splitCommandArgs } from "../src/config.js";
import { buildTirionInvocation, discoverNextIssue, scanLocalIssues } from "../src/integrations.js";
import { createShiftLogger, readShiftEvents } from "../src/logger.js";
import { openNightShiftMemory } from "../src/memory.js";
import { generateMorningReport } from "../src/report.js";
import { createNightShiftRuntime, parseTriageDecision } from "../src/workflow.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function cleanTestEnv(overrides = {}) {
  return {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ""}`,
    NIGHT_SHIFT_NO_ENV_FILE: "true",
    OMEGA_MODEL: "echo",
    NIGHT_SHIFT_TEST_CMD: "node test.mjs",
    SONAR_PROJECT_KEY: "",
    SONAR_ORGANIZATION: "",
    SONAR_TOKEN: "",
    GITHUB_REPO: "",
    GITHUB_TOKEN: "",
    TIRION_BUILD_PROVIDER_PROFILE: "",
    TIRION_BUILD_BASE_MODEL: "",
    TIRION_REASONING_EFFORT: "",
    OLLAMA_NUM_CTX: "",
    NIGHT_SHIFT_OPEN_PR: "false",
    NIGHT_SHIFT_PUSH_PR_FIXES: "false",
    ...overrides,
  };
}

async function execGit(repoDir, args) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", repoDir, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`git ${args.join(" ")} failed: ${stderr}`));
      }
    });
  });
}

async function createTempTargetRepo({ failingTest = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-test-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "sample-target", version: "1.0.0", type: "module", scripts: { test: "node test.mjs" } }, null, 2)
  );
  writeFileSync(path.join(dir, "src", "app.js"), "// TODO: add greeting helper\nexport function greet(name) { return `hi ${name}`; }\n");
  writeFileSync(
    path.join(dir, "test.mjs"),
    failingTest
      ? "import assert from 'node:assert/strict'; assert.equal(1, 2);\n"
      : "import assert from 'node:assert/strict'; import { greet } from './src/app.js'; assert.equal(greet('ada'), 'hi ada');\n"
  );
  await execGit(dir, ["init", "-b", "main"]);
  await execGit(dir, ["config", "user.email", "test@example.com"]);
  await execGit(dir, ["config", "user.name", "Night Shift Test"]);
  await execGit(dir, ["add", "."]);
  await execGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function createFakeTirionScript(dir, mode = "fix") {
  const scriptPath = path.join(dir, "fake-tirion.mjs");
  const source = [
    `#!${process.execPath}`,
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "const mode = process.env.FAKE_TIRION_MODE || 'fix';",
    "if (process.env.TIRION_SIGNAL_FILE) { writeFileSync(process.env.TIRION_SIGNAL_FILE, 'started'); }",
    "if (mode === 'hang') { setInterval(() => {}, 1000); }",
    "else if (mode === 'fix') {",
    "  appendFileSync(path.join(process.cwd(), 'src', 'app.js'), '// resolved by tirion\\n');",
    "  process.stdout.write('Applied fix via tirion');",
    "} else if (mode === 'break-test') {",
    "  writeFileSync(path.join(process.cwd(), 'test.mjs'), \"import assert from 'node:assert/strict'; assert.equal(1, 2);\\n\");",
    "  process.stdout.write('Applied broken edit');",
    "}",
  ].join("\n");
  writeFileSync(scriptPath, `${source}\n`, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("splitCommandArgs parses command and quoted arguments without a shell", () => {
  assert.deepEqual(splitCommandArgs('node --test "test/a b.js"'), {
    command: "node",
    args: ["--test", "test/a b.js"],
  });
  assert.throws(() => splitCommandArgs('node "unterminated'), /Unterminated quote/);
});

test("loadConfig trims trailing slashes from SONAR_HOST_URL without breaking scheme", () => {
  assert.equal(loadConfig({ projectDir: REPO_ROOT, env: {} }).sonar.hostUrl, "https://sonarcloud.io");
  assert.equal(
    loadConfig({ projectDir: REPO_ROOT, env: { SONAR_HOST_URL: "https://sonarcloud.io///" } }).sonar.hostUrl,
    "https://sonarcloud.io"
  );
  assert.equal(
    loadConfig({ projectDir: REPO_ROOT, env: { SONAR_HOST_URL: "http://localhost:9000/" } }).sonar.hostUrl,
    "http://localhost:9000"
  );
});

test("parseTriageDecision handles structured JSON and freeform fallback", () => {
  const issue = { id: "sonar-1", source: "sonar", title: "Remove unused var", file: "src/a.js", line: 4, details: "x" };
  const parsed = parseTriageDecision('Here is my plan:\n{"safeToAutoFix":false,"reason":"Needs migration","fixPrompt":"skip"}', issue);
  assert.equal(parsed.safeToAutoFix, false);
  assert.equal(parsed.reason, "Needs migration");

  const fallback = parseTriageDecision("plain echo response without json", issue);
  assert.equal(fallback.safeToAutoFix, true);
  assert.match(fallback.fixPrompt, /sonar-1/);

  const withSnippet = parseTriageDecision(
    '{"safeToAutoFix":true,"reason":"ok","fixPrompt":"Simplify"}',
    { ...issue, file: "src/config.js", line: 83 },
    REPO_ROOT
  );
  assert.match(withSnippet.fixPrompt, /Code context \(src\/config\.js lines 79-87\):/);
  assert.match(withSnippet.fixPrompt, /SONAR_HOST_URL/);
});

test("discoverNextIssue prioritizes SonarQube and skips memory-handled issues", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-disc-"));
  try {
    const config = loadConfig({
      projectDir: tmpDir,
      targetRepo: tmpDir,
      env: {
        SONAR_PROJECT_KEY: "org_repo",
        SONAR_TOKEN: "tok",
        GITHUB_REPO: "org/repo",
      },
    });
    const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
    await memory.recordOutcome({ issueKey: "sonar-K1", status: "resolved", summary: "done" });

    const fakeFetch = async (url) => {
      if (String(url).includes("sonarcloud.io")) {
        return new Response(
          JSON.stringify({
            issues: [
              { key: "K1", message: "Old issue", severity: "MINOR", component: "org_repo:src/a.js", line: 1 },
              { key: "K2", message: "New Sonar bug", severity: "MAJOR", component: "org_repo:src/b.js", line: 9 },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([{ number: 7, title: "GitHub bug", body: "details" }]), { status: 200 });
    };

    const next = await discoverNextIssue(config, memory, fakeFetch);
    assert.equal(next.status, "discovered");
    assert.equal(next.issue.id, "sonar-K2");
    memory.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("workflow commits fix on branch only when tests and SonarQube gate pass, and rolls back on failure", async () => {
  const targetRepo = await createTempTargetRepo();
  const toolsDir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-tools-"));
  const stateBase = mkdtempSync(path.join(os.tmpdir(), "g-resolver-state-"));
  try {
    const fakeTirion = createFakeTirionScript(toolsDir, "fix");
    const envOk = cleanTestEnv({
      TIRION_BIN: fakeTirion,
      SONAR_PROJECT_KEY: "org_repo",
      SONAR_TOKEN: "tok",
      NIGHT_SHIFT_STATE_DIR: path.join(stateBase, "state"),
      NIGHT_SHIFT_RUNS_DIR: path.join(stateBase, "runs"),
    });
    const config = loadConfig({ projectDir: targetRepo, targetRepo, env: envOk });
    const logger = createShiftLogger(config.runsDir, { stdout: false });
    const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
    const fakeFetch = async (url) => {
      if (String(url).includes("/api/issues/search")) {
        return new Response(JSON.stringify({ issues: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ projectStatus: { status: "OK", conditions: [] } }), { status: 200 });
    };
    const runtime = await createNightShiftRuntime({ config, memory, logger, fetchImpl: fakeFetch });

    // Local scan finds the TODO in src/app.js -> Tirion fixes it -> gate passes -> committed on night-shift branch.
    const localFound = scanLocalIssues(targetRepo);
    assert.equal(localFound.length, 1);

    const cycle1 = await runtime.runOrResumeCycle();
    assert.equal(cycle1.result.status, "succeeded");
    assert.equal(cycle1.outcome.status, "resolved");
    assert.equal(cycle1.outcome.gateStatus, "OK");

    const currentBranch = await execGit(targetRepo, ["rev-parse", "--abbrev-ref", "HEAD"]);
    assert.equal(currentBranch, "main");
    const branchList = await execGit(targetRepo, ["branch", "--list", "night-shift/*"]);
    assert.match(branchList, /night-shift\//);

    // Second issue with broken edit -> verify_gate must refuse commit and revert working tree.
    envOk.FAKE_TIRION_MODE = "break-test";
    const cycle2 = await runtime.runOrResumeCycle({
      issue: { id: "gh-99", source: "github", title: "Unsafe refactor", severity: "MAJOR", details: "break" },
    });
    assert.equal(cycle2.result.status, "succeeded");
    assert.equal(cycle2.outcome.status, "needs_attention");
    assert.equal(cycle2.outcome.gateStatus, "TESTS_FAILED");
    assert.equal(await execGit(targetRepo, ["status", "--porcelain"]), "");

    const report = await generateMorningReport({ config, memory, runsStore: runtime.runsStore });
    assert.match(report.markdown, /Issues & tech debt resolved: 1/);
    assert.match(report.markdown, /Resolved & gated total: 1/);
    assert.match(report.markdown, /Needs your attention: 1/);
    assert.ok(existsSync(report.reportPath));

    runtime.close();
    memory.close();
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(toolsDir, { recursive: true, force: true });
    rmSync(stateBase, { recursive: true, force: true });
  }
});

test("pull-the-plug test: SIGKILL mid-workflow resumes from checkpoint without repeating completed steps", async () => {
  const targetRepo = await createTempTargetRepo();
  const toolsDir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-kill-tools-"));
  const stateBase = mkdtempSync(path.join(os.tmpdir(), "g-resolver-kill-state-"));
  try {
    const fakeTirion = createFakeTirionScript(toolsDir, "hang");
    const signalFile = path.join(stateBase, "tirion-started.txt");
    const discoverCounterFile = path.join(stateBase, "discover-count.txt");
    const runnerScript = path.join(stateBase, "runner.mjs");

    // Standalone worker script exercising the real production modules across process restarts.
    writeFileSync(
      runnerScript,
      `
import { appendFileSync } from "node:fs";
import { loadConfig } from ${JSON.stringify(path.join(REPO_ROOT, "src", "config.js"))};
import { createShiftLogger } from ${JSON.stringify(path.join(REPO_ROOT, "src", "logger.js"))};
import { openNightShiftMemory } from ${JSON.stringify(path.join(REPO_ROOT, "src", "memory.js"))};
import { createNightShiftRuntime } from ${JSON.stringify(path.join(REPO_ROOT, "src", "workflow.js"))};

const config = loadConfig({ projectDir: ${JSON.stringify(targetRepo)}, targetRepo: ${JSON.stringify(targetRepo)} });
const logger = createShiftLogger(config.runsDir, { stdout: false });
const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
const runtime = await createNightShiftRuntime({
  config,
  memory,
  logger,
  hooks: {
    onEvent(ev) {
      if (ev.kind === "workflow.step.started" && ev.nodeId === "discover") {
        appendFileSync(${JSON.stringify(discoverCounterFile)}, "1\\n");
      }
    },
  },
});
const out = await runtime.runOrResumeCycle({ threadId: "pull-plug-thread" });
process.stdout.write(JSON.stringify(out));
runtime.close();
memory.close();
`,
      "utf8"
    );

    const sharedEnv = cleanTestEnv({
      TIRION_BIN: fakeTirion,
      TIRION_SIGNAL_FILE: signalFile,
      NIGHT_SHIFT_FLAKY_RUNS: "0",
      NIGHT_SHIFT_DOCS_DRIFT: "false",
      NIGHT_SHIFT_DEPS_WATCH: "false",
      NIGHT_SHIFT_STATE_DIR: path.join(stateBase, "state"),
      NIGHT_SHIFT_RUNS_DIR: path.join(stateBase, "runs"),
    });

    // Process 1: starts workflow, completes discover + triage, then hangs inside apply_fix -> SIGKILL!
    const proc1 = spawn(process.execPath, [runnerScript], {
      env: { ...sharedEnv, FAKE_TIRION_MODE: "hang" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 25_000;
      const poll = setInterval(() => {
        if (existsSync(signalFile)) {
          clearInterval(poll);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(poll);
          reject(new Error("Timed out waiting for child process to reach apply_fix"));
        }
      }, 40);
      proc1.once("exit", (code) => {
        if (!existsSync(signalFile)) {
          clearInterval(poll);
          reject(new Error(`Process 1 exited unexpectedly with code ${code}`));
        }
      });
    });

    proc1.kill("SIGKILL");
    await new Promise((resolve) => proc1.once("exit", resolve));

    // Process 2: restarted fresh process with working Tirion resumes from saved checkpoint!
    const proc2Output = await new Promise((resolve, reject) => {
      const proc2 = spawn(process.execPath, [runnerScript], {
        env: { ...sharedEnv, FAKE_TIRION_MODE: "fix", TIRION_SIGNAL_FILE: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc2.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
      });
      proc2.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      proc2.on("close", (code) => {
        if (code === 0) {
          resolve(JSON.parse(stdout));
        } else {
          reject(new Error(`Process 2 failed (${code}): ${stderr}`));
        }
      });
    });

    assert.equal(proc2Output.resumed, true);
    assert.equal(proc2Output.threadId, "pull-plug-thread");
    assert.equal(proc2Output.result.status, "succeeded");
    assert.equal(proc2Output.outcome.status, "resolved");

    // Verify discover ran ONLY ONCE across both processes (completed steps were NOT repeated).
    const discoverRuns = readFileSync(discoverCounterFile, "utf8").trim().split("\n").length;
    assert.equal(discoverRuns, 1);

    const events = readShiftEvents(path.join(stateBase, "runs"));
    assert.ok(events.some((ev) => ev.type === "shift.resumed"));
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(toolsDir, { recursive: true, force: true });
    rmSync(stateBase, { recursive: true, force: true });
  }
});

test("cli shift, status, and report commands execute cleanly", async () => {
  const targetRepo = await createTempTargetRepo();
  const stateBase = mkdtempSync(path.join(os.tmpdir(), "g-resolver-cli-"));
  const runCliCmd = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "src", "cli.js"), ...args], {
        cwd: REPO_ROOT,
        env: cleanTestEnv({
          TARGET_REPO: targetRepo,
          NIGHT_SHIFT_FLAKY_RUNS: "0",
          NIGHT_SHIFT_DOCS_DRIFT: "false",
          NIGHT_SHIFT_DEPS_WATCH: "false",
          NIGHT_SHIFT_STATE_DIR: path.join(stateBase, "state"),
          NIGHT_SHIFT_RUNS_DIR: path.join(stateBase, "runs"),
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      child.on("close", (code) => {
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(`cli ${args.join(" ")} failed (${code}): ${stderr}`));
        }
      });
    });

  try {
    await runCliCmd(["shift", "--dry-run", "--max-cycles", "1", "--interval-ms", "10"]);
    const statusJson = JSON.parse(await runCliCmd(["status"]));
    assert.equal(statusJson.runsCount, 1);
    assert.equal(statusJson.interruptedThread, null);
    assert.equal(statusJson.outcomesCount, 1);

    const reportOut = await runCliCmd(["report"]);
    assert.match(reportOut, /Morning Report/);
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(stateBase, { recursive: true, force: true });
  }
});

test("flaky test hunter detects intermittent failure, requires multi-run pass streak, and updates Morning Report", async () => {
  const targetRepo = await createTempTargetRepo();
  const toolsDir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-flake-tools-"));
  const stateBase = mkdtempSync(path.join(os.tmpdir(), "g-resolver-flake-state-"));
  const counterFile = path.join(stateBase, "test-runs.txt");

  try {
    // Make test.mjs intermittently fail every 2nd run until stabilized.
    writeFileSync(
      path.join(targetRepo, "test.mjs"),
      [
        "import assert from 'node:assert/strict';",
        "import { appendFileSync, readFileSync } from 'node:fs';",
        `const counter = ${JSON.stringify(counterFile)};`,
        "appendFileSync(counter, '1\\n');",
        "const n = readFileSync(counter, 'utf8').trim().split('\\n').length;",
        "assert.notEqual(n % 2, 0, 'Simulated intermittent race condition');",
      ].join("\n")
    );
    await execGit(targetRepo, ["add", "."]);
    await execGit(targetRepo, ["commit", "-m", "test: introduce flaky check"]);

    const tirionScript = path.join(toolsDir, "tirion-flake.mjs");
    writeFileSync(
      tirionScript,
      [
        `#!${process.execPath}`,
        "import { writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        "writeFileSync(path.join(process.cwd(), 'test.mjs'), \"import assert from 'node:assert/strict'; assert.equal(1, 1);\\n\");",
        "process.stdout.write('Stabilized flaky test');",
      ].join("\n"),
      "utf8"
    );
    chmodSync(tirionScript, 0o755);

    const env = cleanTestEnv({
      TIRION_BIN: tirionScript,
      NIGHT_SHIFT_FLAKY_RUNS: "3",
      NIGHT_SHIFT_DOCS_DRIFT: "false",
      NIGHT_SHIFT_STATE_DIR: path.join(stateBase, "state"),
      NIGHT_SHIFT_RUNS_DIR: path.join(stateBase, "runs"),
    });

    const config = loadConfig({ projectDir: targetRepo, targetRepo, env });
    const logger = createShiftLogger(config.runsDir, { stdout: false });
    const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
    const runtime = await createNightShiftRuntime({ config, memory, logger });

    const cycle = await runtime.runOrResumeCycle();
    assert.equal(cycle.result.status, "succeeded");
    assert.equal(cycle.outcome.status, "resolved");
    assert.equal(cycle.outcome.gateStatus, "STREAK_3_PASS");
    assert.match(cycle.outcome.issueId, /^flake-/);

    const report = await generateMorningReport({ config, memory, runsStore: runtime.runsStore });
    assert.match(report.markdown, /Flaky tests fixed: 1/);

    runtime.close();
    memory.close();
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(toolsDir, { recursive: true, force: true });
    rmSync(stateBase, { recursive: true, force: true });
  }
});

test("docs drift fixer detects undocumented export in latest commit and commits README update", async () => {
  const targetRepo = await createTempTargetRepo();
  const toolsDir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-drift-tools-"));
  const stateBase = mkdtempSync(path.join(os.tmpdir(), "g-resolver-drift-state-"));

  try {
    writeFileSync(path.join(targetRepo, "README.md"), "# Sample App\n\nExports `greet`.\n");
    await execGit(targetRepo, ["add", "README.md"]);
    await execGit(targetRepo, ["commit", "-m", "docs: add README"]);

    // Code-only commit adding a new public export without updating README.md.
    writeFileSync(
      path.join(targetRepo, "src", "app.js"),
      "export function greet(name) { return `hi ${name}`; }\nexport function computeChecksums(x) { return x.length; }\n"
    );
    await execGit(targetRepo, ["add", "src/app.js"]);
    await execGit(targetRepo, ["commit", "-m", "feat: add computeChecksums helper"]);

    const tirionScript = path.join(toolsDir, "tirion-docs.mjs");
    writeFileSync(
      tirionScript,
      [
        `#!${process.execPath}`,
        "import { appendFileSync } from 'node:fs';",
        "import path from 'node:path';",
        "appendFileSync(path.join(process.cwd(), 'README.md'), '\\n- `computeChecksums(x)` helper\\n');",
        "process.stdout.write('Updated README with computeChecksums');",
      ].join("\n"),
      "utf8"
    );
    chmodSync(tirionScript, 0o755);

    const env = cleanTestEnv({
      TIRION_BIN: tirionScript,
      NIGHT_SHIFT_FLAKY_RUNS: "0",
      NIGHT_SHIFT_DOCS_DRIFT: "true",
      NIGHT_SHIFT_STATE_DIR: path.join(stateBase, "state"),
      NIGHT_SHIFT_RUNS_DIR: path.join(stateBase, "runs"),
    });

    const config = loadConfig({ projectDir: targetRepo, targetRepo, env });
    const logger = createShiftLogger(config.runsDir, { stdout: false });
    const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
    const runtime = await createNightShiftRuntime({ config, memory, logger });

    const cycle = await runtime.runOrResumeCycle();
    assert.equal(cycle.result.status, "succeeded");
    assert.equal(cycle.outcome.status, "resolved");
    assert.match(cycle.outcome.issueId, /^docs-drift-/);
    assert.deepEqual(cycle.outcome.changedFiles, ["README.md"]);

    const report = await generateMorningReport({ config, memory, runsStore: runtime.runsStore });
    assert.match(report.markdown, /Docs drift updated: 1/);

    runtime.close();
    memory.close();
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(toolsDir, { recursive: true, force: true });
    rmSync(stateBase, { recursive: true, force: true });
  }
});

test("dependency night watch detects vulnerable npm dependency, applies update via Tirion, and updates Morning Report", async () => {
  const targetRepo = await createTempTargetRepo();
  const toolsDir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-deps-tools-"));
  const stateBase = mkdtempSync(path.join(os.tmpdir(), "g-resolver-deps-state-"));

  try {
    writeFileSync(
      path.join(targetRepo, "package.json"),
      JSON.stringify({ name: "sample-target", version: "1.0.0", type: "module", dependencies: { "left-pad": "1.0.0" } }, null, 2)
    );
    writeFileSync(path.join(targetRepo, "package-lock.json"), JSON.stringify({ name: "sample-target", lockfileVersion: 3 }));
    await execGit(targetRepo, ["add", "."]);
    await execGit(targetRepo, ["commit", "-m", "chore: add sample dependency"]);

    // Fake npm executable reporting a vulnerable dependency on `npm audit --json`.
    const fakeNpm = path.join(toolsDir, "npm");
    writeFileSync(
      fakeNpm,
      [
        `#!${process.execPath}`,
        "if (process.argv.includes('audit')) {",
        "  process.stdout.write(JSON.stringify({ vulnerabilities: { 'left-pad': { name: 'left-pad', severity: 'high', range: '<1.3.0', fixAvailable: true } } }));",
        "  process.exit(1);",
        "}",
        "process.stdout.write('{}');",
      ].join("\n"),
      "utf8"
    );
    chmodSync(fakeNpm, 0o755);

    const tirionScript = path.join(toolsDir, "tirion-deps.mjs");
    writeFileSync(
      tirionScript,
      [
        `#!${process.execPath}`,
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        "const pkgPath = path.join(process.cwd(), 'package.json');",
        "const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));",
        "pkg.dependencies['left-pad'] = '1.3.0';",
        "writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));",
        "process.stdout.write('Updated left-pad to 1.3.0');",
      ].join("\n"),
      "utf8"
    );
    chmodSync(tirionScript, 0o755);

    const env = cleanTestEnv({
      PATH: `${toolsDir}:${path.dirname(process.execPath)}:${process.env.PATH || ""}`,
      TIRION_BIN: tirionScript,
      NIGHT_SHIFT_FLAKY_RUNS: "0",
      NIGHT_SHIFT_DOCS_DRIFT: "false",
      NIGHT_SHIFT_DEPS_WATCH: "true",
      NIGHT_SHIFT_STATE_DIR: path.join(stateBase, "state"),
      NIGHT_SHIFT_RUNS_DIR: path.join(stateBase, "runs"),
    });

    const config = loadConfig({ projectDir: targetRepo, targetRepo, env });
    const logger = createShiftLogger(config.runsDir, { stdout: false });
    const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
    const runtime = await createNightShiftRuntime({ config, memory, logger });

    const cycle = await runtime.runOrResumeCycle();
    assert.equal(cycle.result.status, "succeeded");
    assert.equal(cycle.outcome.status, "resolved");
    assert.match(cycle.outcome.issueId, /^deps-left-pad-/);
    assert.deepEqual(cycle.outcome.changedFiles, ["package.json"]);

    const report = await generateMorningReport({ config, memory, runsStore: runtime.runsStore });
    assert.match(report.markdown, /Dependencies updated: 1/);

    runtime.close();
    memory.close();
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(toolsDir, { recursive: true, force: true });
    rmSync(stateBase, { recursive: true, force: true });
  }
});

test("pull request babysitter spots failing PR check, fixes PR branch via Tirion, and updates Morning Report", async () => {
  const targetRepo = await createTempTargetRepo();
  const toolsDir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-pr-tools-"));
  const stateBase = mkdtempSync(path.join(os.tmpdir(), "g-resolver-pr-state-"));

  try {
    // Create an open PR branch with a broken test while main stays green.
    await execGit(targetRepo, ["checkout", "-b", "feat/login-fix"]);
    writeFileSync(path.join(targetRepo, "test.mjs"), "import assert from 'node:assert/strict'; assert.equal(1, 2);\n");
    await execGit(targetRepo, ["add", "test.mjs"]);
    await execGit(targetRepo, ["commit", "-m", "wip: broken test on PR branch"]);
    await execGit(targetRepo, ["checkout", "main"]);

    const tirionScript = path.join(toolsDir, "tirion-pr.mjs");
    writeFileSync(
      tirionScript,
      [
        `#!${process.execPath}`,
        "import { writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        "writeFileSync(path.join(process.cwd(), 'test.mjs'), \"import assert from 'node:assert/strict'; assert.equal(2, 2);\\n\");",
        "process.stdout.write('Fixed failing test on PR branch');",
      ].join("\n"),
      "utf8"
    );
    chmodSync(tirionScript, 0o755);

    const fakeFetch = async (url) => {
      const target = String(url);
      if (target.includes("/pulls?")) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: "Fix login timeout",
              html_url: "https://github.com/org/repo/pull/42",
              head: { ref: "feat/login-fix", sha: "abc1234567890" },
            },
          ]),
          { status: 200 }
        );
      }
      if (target.includes("/check-runs")) {
        return new Response(
          JSON.stringify({
            check_runs: [
              {
                name: "unit-tests",
                conclusion: "failure",
                output: { title: "AssertionError: 1 == 2" },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response("[]", { status: 200 });
    };

    const env = cleanTestEnv({
      TIRION_BIN: tirionScript,
      GITHUB_REPO: "org/repo",
      NIGHT_SHIFT_FLAKY_RUNS: "0",
      NIGHT_SHIFT_DOCS_DRIFT: "false",
      NIGHT_SHIFT_DEPS_WATCH: "false",
      NIGHT_SHIFT_PR_BABYSITTER: "true",
      NIGHT_SHIFT_STATE_DIR: path.join(stateBase, "state"),
      NIGHT_SHIFT_RUNS_DIR: path.join(stateBase, "runs"),
    });

    const config = loadConfig({ projectDir: targetRepo, targetRepo, env });
    const logger = createShiftLogger(config.runsDir, { stdout: false });
    const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
    const runtime = await createNightShiftRuntime({ config, memory, logger, fetchImpl: fakeFetch });

    const cycle = await runtime.runOrResumeCycle();
    assert.equal(cycle.result.status, "succeeded");
    assert.equal(cycle.outcome.status, "resolved");
    assert.equal(cycle.outcome.issueId, "pr-42-abc1234");
    assert.equal(cycle.outcome.branch, "feat/login-fix");
    assert.equal(await execGit(targetRepo, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");

    const prCommitMsg = await execGit(targetRepo, ["log", "-n", "1", "--format=%s", "feat/login-fix"]);
    assert.match(prCommitMsg, /pr-42-abc1234/);

    const report = await generateMorningReport({ config, memory, runsStore: runtime.runsStore });
    assert.match(report.markdown, /Pull requests fixed: 1/);

    runtime.close();
    memory.close();
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(toolsDir, { recursive: true, force: true });
    rmSync(stateBase, { recursive: true, force: true });
  }
});

test("buildTirionInvocation configures Ollama defaults and strips unsafe http OPENAI_BASE_URL", () => {
  const cfg = loadConfig({
    projectDir: REPO_ROOT,
    env: {
      OMEGA_MODEL: "ollama:qwen2.5:7b",
      OPENAI_BASE_URL: "http://34.41.10.8:4000/v1",
      OPENAI_API_KEY: "dummy",
    },
  });
  const { args, env } = buildTirionInvocation(cfg, "Fix bug");
  assert.ok(args.includes("--in-process"));
  assert.ok(args.includes("--mode") && args.includes("build"));
  assert.ok(args.includes("--timeout") && args.includes("285"));
  assert.equal(args.at(-2), "--prompt");
  assert.equal(args.at(-1), "Fix bug");
  assert.equal(env.TIRION_BUILD_PROVIDER_PROFILE, "ollama");
  assert.equal(env.TIRION_BUILD_BASE_MODEL, "qwen2.5:7b");
  assert.equal(env.OLLAMA_NUM_CTX, "32768");
  assert.equal(env.OPENAI_BASE_URL, undefined);
});

test("apply_fix retries once with test failure feedback when first edit breaks tests", async () => {
  const targetRepo = await createTempTargetRepo();
  const toolsDir = mkdtempSync(path.join(os.tmpdir(), "g-resolver-retry-tools-"));
  const stateBase = mkdtempSync(path.join(os.tmpdir(), "g-resolver-retry-state-"));
  const counterFile = path.join(stateBase, "tirion-calls.txt");
  const seenPromptFile = path.join(stateBase, "retry-prompt.txt");
  try {
    const tirionScript = path.join(toolsDir, "tirion-retry.mjs");
    writeFileSync(
      tirionScript,
      [
        `#!${process.execPath}`,
        "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        `appendFileSync(${JSON.stringify(counterFile)}, '1\\n');`,
        `const n = readFileSync(${JSON.stringify(counterFile)}, 'utf8').trim().split('\\n').length;`,
        "const prompt = process.argv.at(-1) || '';",
        "if (n === 1) {",
        "  writeFileSync(path.join(process.cwd(), 'src', 'app.js'), 'export function greet() { return \"broken\"; }\\n');",
        "} else {",
        `  writeFileSync(${JSON.stringify(seenPromptFile)}, prompt);`,
        "  writeFileSync(path.join(process.cwd(), 'src', 'app.js'), 'export function greet(name) { return `hi ${name}`; }\\n// fixed retry\\n');",
        "}",
      ].join("\n"),
      "utf8"
    );
    chmodSync(tirionScript, 0o755);

    const env = cleanTestEnv({
      TIRION_BIN: tirionScript,
      NIGHT_SHIFT_FLAKY_RUNS: "0",
      NIGHT_SHIFT_DOCS_DRIFT: "false",
      NIGHT_SHIFT_DEPS_WATCH: "false",
      NIGHT_SHIFT_STATE_DIR: path.join(stateBase, "state"),
      NIGHT_SHIFT_RUNS_DIR: path.join(stateBase, "runs"),
    });
    const config = loadConfig({ projectDir: targetRepo, targetRepo, env });
    const logger = createShiftLogger(config.runsDir, { stdout: false });
    const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
    const runtime = await createNightShiftRuntime({ config, memory, logger });

    const cycle = await runtime.runOrResumeCycle();
    assert.equal(cycle.result.status, "succeeded");
    assert.equal(cycle.outcome.status, "resolved");
    assert.equal(cycle.outcome.gateStatus, "LOCAL_PASS");
    assert.match(readFileSync(seenPromptFile, "utf8"), /Your previous edit broke tests/);

    runtime.close();
    memory.close();
  } finally {
    rmSync(targetRepo, { recursive: true, force: true });
    rmSync(toolsDir, { recursive: true, force: true });
    rmSync(stateBase, { recursive: true, force: true });
  }
});
