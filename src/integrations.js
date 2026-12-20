import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

const EXCLUDED_GIT_PATHS = [":(exclude)runs", ":(exclude).night-shift"];
const LOCAL_SKIP_DIRS = new Set(["node_modules", ".git", ".night-shift", "runs", "dist", "coverage"]);
const MAX_OUTPUT_BYTES = 16_384;

/** Spawn a command without a shell and return capped stdout/stderr and exit status. */
export function runProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = options.timeoutMs ?? 60_000;
    let settled = false;
    let stdout = "";
    let stderr = "";

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        resolve({ ok: false, code: null, stdout, stderr, timedOut: true, errorCode: "ETIMEDOUT" });
      }
    }, timeoutMs);
    timer.unref?.();

    const append = (buf, chunk) => (buf + chunk.toString("utf8")).slice(-MAX_OUTPUT_BYTES);
    child.stdout?.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        code: null,
        stdout,
        stderr: error.message,
        timedOut: false,
        errorCode: error.code || "SPAWN_ERROR",
      });
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr, timedOut: false, errorCode: null });
    });
  });
}

function sonarAuthHeaders(token) {
  if (!token) {
    return {};
  }
  const encoded = Buffer.from(`${token}:`, "utf8").toString("base64");
  return { Authorization: `Basic ${encoded}` };
}

/** Query open issues from SonarQube Cloud or Server. */
export async function fetchSonarIssues(sonar, fetchImpl = fetch) {
  if (!sonar.projectKey) {
    return { issues: [], error: null };
  }
  const params = new URLSearchParams({
    componentKeys: sonar.projectKey,
    resolved: "false",
    ps: "10",
  });
  if (sonar.organization) {
    params.set("organization", sonar.organization);
  }
  const url = `${sonar.hostUrl}/api/issues/search?${params.toString()}`;
  try {
    const res = await fetchImpl(url, { headers: sonarAuthHeaders(sonar.token) });
    if (!res.ok) {
      return { issues: [], error: `SonarQube API returned HTTP ${res.status}` };
    }
    const payload = await res.json();
    const issues = (payload.issues ?? []).map((item) => ({
      id: `sonar-${item.key}`,
      source: "sonar",
      title: item.message,
      severity: item.severity || "MAJOR",
      type: item.type || "CODE_SMELL",
      rule: item.rule || "",
      file: item.component ? String(item.component).split(":").pop() : "",
      line: item.line ?? null,
      details: `SonarQube rule ${item.rule || "unknown"} (${item.severity || "MAJOR"}) at ${item.component || "unknown"}:${item.line ?? "?"}`,
    }));
    return { issues, error: null };
  } catch (error) {
    return { issues: [], error: `SonarQube lookup failed: ${error.message}` };
  }
}

/** Check the SonarQube project quality gate status. */
export async function fetchSonarQualityGate(sonar, fetchImpl = fetch) {
  if (!sonar.projectKey) {
    return { configured: false, status: "NOT_CONFIGURED", conditions: [] };
  }
  const url = `${sonar.hostUrl}/api/qualitygates/project_status?projectKey=${encodeURIComponent(sonar.projectKey)}`;
  try {
    const res = await fetchImpl(url, { headers: sonarAuthHeaders(sonar.token) });
    if (!res.ok) {
      return { configured: true, status: "ERROR", error: `HTTP ${res.status}`, conditions: [] };
    }
    const payload = await res.json();
    const projectStatus = payload.projectStatus ?? {};
    return {
      configured: true,
      status: projectStatus.status || "UNKNOWN",
      conditions: projectStatus.conditions ?? [],
    };
  } catch (error) {
    return { configured: true, status: "ERROR", error: error.message, conditions: [] };
  }
}

function githubHeaders(token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "g-resolver-night-shift",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/** Query open GitHub issues (excluding pull requests) via REST API. */
export async function fetchGithubIssues(github, fetchImpl = fetch) {
  if (!github.repo) {
    return { issues: [], error: null };
  }
  const url = `https://api.github.com/repos/${github.repo}/issues?state=open&per_page=10`;
  try {
    const res = await fetchImpl(url, { headers: githubHeaders(github.token) });
    if (!res.ok) {
      return { issues: [], error: `GitHub API returned HTTP ${res.status}` };
    }
    const payload = await res.json();
    const issues = (Array.isArray(payload) ? payload : [])
      .filter((item) => !item.pull_request)
      .map((item) => ({
        id: `gh-${item.number}`,
        source: "github",
        title: item.title,
        severity: "MAJOR",
        type: "ISSUE",
        rule: "",
        file: "",
        line: null,
        url: item.html_url || "",
        details: item.body || item.title,
      }));
    return { issues, error: null };
  } catch (error) {
    return { issues: [], error: `GitHub lookup failed: ${error.message}` };
  }
}

const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);

/** Watch open GitHub PRs and surface the first PR with failing CI check-runs. */
export async function detectFailingPullRequests(config, fetchImpl = fetch) {
  if (!config.github.repo || !config.prBabysitter?.enabled) {
    return { issues: [], error: null };
  }
  const headers = githubHeaders(config.github.token);
  const pullsUrl = `https://api.github.com/repos/${config.github.repo}/pulls?state=open&per_page=5`;
  try {
    const res = await fetchImpl(pullsUrl, { headers });
    if (!res.ok) {
      return { issues: [], error: `GitHub PR lookup returned HTTP ${res.status}` };
    }
    const pulls = await res.json();
    const issues = [];
    for (const pr of Array.isArray(pulls) ? pulls : []) {
      const sha = pr.head?.sha;
      const branch = pr.head?.ref;
      if (!sha || !branch) {
        continue;
      }
      const checksUrl = `https://api.github.com/repos/${config.github.repo}/commits/${sha}/check-runs`;
      const checksRes = await fetchImpl(checksUrl, { headers });
      if (!checksRes.ok) {
        continue;
      }
      const checksPayload = await checksRes.json();
      const failed = (checksPayload.check_runs ?? []).filter((run) => FAILING_CONCLUSIONS.has(run.conclusion));
      if (failed.length === 0) {
        continue;
      }
      const checkNames = failed.map((run) => run.name).join(", ");
      const summaryLines = failed.map((run) => `${run.name} (${run.conclusion}): ${run.output?.title || run.output?.summary || "failed"}`);
      issues.push({
        id: `pr-${pr.number}-${sha.slice(0, 7)}`,
        source: "pr-babysitter",
        title: `Fix failing PR #${pr.number} (${checkNames}): ${pr.title}`,
        severity: "CRITICAL",
        type: "BUG",
        rule: "pr-babysitter",
        file: "",
        line: null,
        prNumber: pr.number,
        prBranch: branch,
        url: pr.html_url || "",
        details: `Open PR #${pr.number} on branch '${branch}' failed checks: ${summaryLines.join("; ")}`,
      });
    }
    return { issues, error: null };
  } catch (error) {
    return { issues: [], error: `PR babysitter lookup failed: ${error.message}` };
  }
}

function collectSourceFiles(dir, rootDir, out = []) {
  if (!existsSync(dir) || out.length >= 100) {
    return out;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (LOCAL_SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, rootDir, out);
    } else if (/\.(js|mjs|ts|tsx|py|go|java)$/i.test(entry.name)) {
      out.push(path.relative(rootDir, full));
    }
    if (out.length >= 100) {
      break;
    }
  }
  return out;
}

/** Read local .night-shift/backlog.json or scan source files for TODO/FIXME items. */
export function scanLocalIssues(targetRepo) {
  const backlogPath = path.join(targetRepo, ".night-shift", "backlog.json");
  if (existsSync(backlogPath)) {
    try {
      const items = JSON.parse(readFileSync(backlogPath, "utf8"));
      if (Array.isArray(items)) {
        return items.map((item, idx) => ({
          id: String(item.id || `local-${idx + 1}`),
          source: "local-backlog",
          title: String(item.title || "Untitled backlog item"),
          severity: String(item.severity || "MAJOR"),
          type: String(item.type || "TASK"),
          rule: String(item.rule || ""),
          file: String(item.file || ""),
          line: item.line ?? null,
          details: String(item.details || item.title || ""),
        }));
      }
    } catch {
      return [];
    }
  }

  const found = [];
  const srcRoot = existsSync(path.join(targetRepo, "src")) ? path.join(targetRepo, "src") : targetRepo;
  for (const relPath of collectSourceFiles(srcRoot, targetRepo)) {
    const lines = readFileSync(path.join(targetRepo, relPath), "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const match = /\/\/\s*(TODO|FIXME):\s*(\S.*)$/.exec(lines[i]);
      if (match) {
        const lineNo = i + 1;
        found.push({
          id: `local-${relPath.replaceAll(/[^a-zA-Z0-9]+/g, "-")}-${lineNo}`,
          source: "local-scan",
          title: `${match[1]}: ${match[2].trim()}`,
          severity: match[1] === "FIXME" ? "MAJOR" : "MINOR",
          type: "CODE_SMELL",
          rule: "local-comment",
          file: relPath,
          line: lineNo,
          details: `${relPath}:${lineNo} -> ${lines[i].trim()}`,
        });
      }
    }
  }
  return found;
}

/** Run the configured test command up to `runs` consecutive times. */
export async function runTestSuite(config, runs = 1) {
  if (config.testCmd.command === "npm" && !existsSync(path.join(config.targetRepo, "package.json"))) {
    return { skipped: true, totalRuns: 0, passedRuns: 0, failedRuns: 0, failures: [] };
  }
  const failures = [];
  let passedRuns = 0;
  for (let attempt = 1; attempt <= runs; attempt += 1) {
    const res = await runProcess(config.testCmd.command, config.testCmd.args, {
      cwd: config.targetRepo,
      env: config.env,
      timeoutMs: 180_000,
    });
    if (res.ok) {
      passedRuns += 1;
    } else {
      failures.push({
        attempt,
        code: res.code,
        snippet: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(-400),
      });
    }
  }
  return { skipped: false, totalRuns: runs, passedRuns, failedRuns: failures.length, failures };
}

/** Rerun the test suite multiple times to catch intermittent or failing tests. */
export async function detectFlakyTests(config) {
  if (config.flaky.runs < 2) {
    return null;
  }
  const suite = await runTestSuite(config, config.flaky.runs);
  if (suite.skipped || suite.failedRuns === 0) {
    return null;
  }
  const firstFailure = suite.failures[0];
  const digest = createHash("sha256").update(firstFailure.snippet).digest("hex").slice(0, 10);
  const intermittent = suite.passedRuns > 0;
  const label = intermittent ? "Flaky test detected" : "Failing test suite detected";
  return {
    id: `flake-${digest}`,
    source: "flaky-test",
    title: `${label} (passed ${suite.passedRuns}/${suite.totalRuns} runs)`,
    severity: "CRITICAL",
    type: "BUG",
    rule: "flaky-test-hunter",
    file: "",
    line: null,
    details: `${label} across ${suite.totalRuns} consecutive runs of '${config.testCmd.command} ${config.testCmd.args.join(" ")}'.\nSample failure (run #${firstFailure.attempt}):\n${firstFailure.snippet}`,
  };
}

function collectMarkdownText(targetRepo) {
  const parts = [];
  const readmePath = path.join(targetRepo, "README.md");
  if (existsSync(readmePath)) {
    parts.push(readFileSync(readmePath, "utf8"));
  }
  const docsDir = path.join(targetRepo, "docs");
  if (existsSync(docsDir)) {
    for (const entry of readdirSync(docsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        parts.push(readFileSync(path.join(docsDir, entry.name), "utf8"));
      }
    }
  }
  return parts.join("\n");
}

function extractAddedSymbolsFromDiff(diffText) {
  const symbols = new Set();
  for (const line of diffText.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) {
      continue;
    }
    const exportMatch = /^\+\s*export\s+(?:async\s+)?(?:function|const|class)\s+([A-Za-z0-9_]+)/.exec(line);
    if (exportMatch) {
      symbols.add(exportMatch[1]);
    }
    const envMatch = /^\+([A-Z][A-Z0-9_]{2,})=/.exec(line);
    if (envMatch) {
      symbols.add(envMatch[1]);
    }
  }
  return [...symbols];
}

/** Detect new exported symbols, scripts, or env keys in HEAD missing from docs. */
export async function detectDocsDrift(config) {
  if (!config.docsDrift.enabled) {
    return null;
  }
  const docsText = collectMarkdownText(config.targetRepo);
  if (!docsText) {
    return null;
  }

  const headInfo = await git(config.targetRepo, ["show", "--name-only", "--format=%H|%s", "HEAD"], config.env);
  if (!headInfo.ok || !headInfo.stdout.trim()) {
    return null;
  }
  const [header, ...changedFiles] = headInfo.stdout.trim().split("\n").filter(Boolean);
  const [headSha = "", subject = ""] = header.split("|");
  if (!headSha || changedFiles.some((file) => file.endsWith(".md"))) {
    return null;
  }

  const codeFiles = changedFiles.filter(
    (file) => /\.(js|mjs|ts|tsx|py|go)$/i.test(file) || file === "package.json" || file === ".env.example"
  );
  if (codeFiles.length === 0) {
    return null;
  }

  const diffRes = await git(config.targetRepo, ["show", "--unified=0", "--format=", "HEAD"], config.env);
  const drifted = extractAddedSymbolsFromDiff(diffRes.ok ? diffRes.stdout : "").filter(
    (symbol) => !docsText.includes(symbol)
  );

  const pkgPath = path.join(config.targetRepo, "package.json");
  if (changedFiles.includes("package.json") && existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      for (const scriptName of Object.keys(pkg.scripts ?? {})) {
        if (scriptName !== "test" && !docsText.includes(scriptName)) {
          drifted.push(`npm run ${scriptName}`);
        }
      }
    } catch {
      // Ignore malformed package.json during drift inspection.
    }
  }

  const uniqueDrifted = [...new Set(drifted)];
  if (uniqueDrifted.length === 0) {
    return null;
  }
  const shortSha = headSha.slice(0, 8);
  return {
    id: `docs-drift-${shortSha}`,
    source: "docs-drift",
    title: `Docs drift after ${shortSha}: ${uniqueDrifted.slice(0, 3).join(", ")} undocumented`,
    severity: "MINOR",
    type: "CODE_SMELL",
    rule: "docs-drift-fixer",
    file: "README.md",
    line: null,
    details: `Commit ${shortSha} (${subject}) modified [${codeFiles.join(", ")}] without updating docs. Undocumented additions: ${uniqueDrifted.join(", ")}.`,
  };
}

function parseJsonSafe(raw) {
  if (!raw || !raw.trim().startsWith("{")) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Spot vulnerable or outdated npm packages in targetRepo. */
export async function detectDependencyIssues(config) {
  if (!config.depsWatch?.enabled) {
    return { issue: null, error: null };
  }
  const pkgPath = path.join(config.targetRepo, "package.json");
  if (!existsSync(pkgPath)) {
    return { issue: null, error: null };
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    return { issue: null, error: null };
  }
  const depCount = Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length;
  if (depCount === 0) {
    return { issue: null, error: null };
  }

  if (existsSync(path.join(config.targetRepo, "package-lock.json"))) {
    const auditRes = await runProcess("npm", ["audit", "--json", "--omit=dev"], {
      cwd: config.targetRepo,
      env: config.env,
      timeoutMs: 15_000,
    });
    const auditJson = parseJsonSafe(auditRes.stdout);
    const vulns = Object.values(auditJson?.vulnerabilities ?? {}).filter((v) => v?.name && v.severity !== "info");
    if (vulns.length > 0) {
      const top = vulns[0];
      const digest = createHash("sha256").update(`audit:${top.name}:${top.range || ""}`).digest("hex").slice(0, 8);
      return {
        issue: {
          id: `deps-${top.name.replaceAll(/[^a-z0-9]+/gi, "-")}-${digest}`,
          source: "dependency-watch",
          title: `Update vulnerable dependency ${top.name} (${top.severity})`,
          severity: top.severity === "critical" || top.severity === "high" ? "CRITICAL" : "MAJOR",
          type: "VULNERABILITY",
          rule: "dependency-night-watch",
          file: "package.json",
          line: null,
          details: `npm audit reported ${top.severity} vulnerability in '${top.name}' (range ${top.range || "*"}, fixAvailable=${Boolean(top.fixAvailable)}).`,
        },
        error: null,
      };
    }
  }

  const outdatedRes = await runProcess("npm", ["outdated", "--json"], {
    cwd: config.targetRepo,
    env: config.env,
    timeoutMs: 15_000,
  });
  const outdatedJson = parseJsonSafe(outdatedRes.stdout);
  if (outdatedJson && !outdatedJson.error) {
    const entries = Object.entries(outdatedJson);
    if (entries.length > 0) {
      const [name, info] = entries[0];
      const targetVer = info?.wanted || info?.latest || "latest";
      const digest = createHash("sha256").update(`${name}:${info?.current}:${targetVer}`).digest("hex").slice(0, 8);
      return {
        issue: {
          id: `deps-${name.replaceAll(/[^a-z0-9]+/gi, "-")}-${digest}`,
          source: "dependency-watch",
          title: `Update outdated package ${name} (${info?.current || "?"} -> ${targetVer})`,
          severity: "MINOR",
          type: "DEPENDENCY",
          rule: "dependency-night-watch",
          file: "package.json",
          line: null,
          details: `Package '${name}' is outdated (current=${info?.current}, wanted=${info?.wanted}, latest=${info?.latest}). Update safely and verify tests.`,
        },
        error: null,
      };
    }
  }
  return { issue: null, error: null };
}

/** Discover the next unhandled issue across SonarQube, PRs, GitHub, Flaky Tests, Dependencies, Docs Drift, and local scans. */
export async function discoverNextIssue(config, memory, fetchImpl = fetch) {
  const errors = [];
  const candidates = [];

  const sonarRes = await fetchSonarIssues(config.sonar, fetchImpl);
  if (sonarRes.error) {
    errors.push(sonarRes.error);
  }
  candidates.push(...sonarRes.issues);

  const prRes = await detectFailingPullRequests(config, fetchImpl);
  if (prRes.error) {
    errors.push(prRes.error);
  }
  candidates.push(...prRes.issues);

  const ghRes = await fetchGithubIssues(config.github, fetchImpl);
  if (ghRes.error) {
    errors.push(ghRes.error);
  }
  candidates.push(...ghRes.issues);

  for (const issue of candidates) {
    if (!(await memory.hasHandledIssue(issue.id))) {
      return { status: "discovered", issue, candidateCount: candidates.length, errors };
    }
  }

  const flakeIssue = await detectFlakyTests(config);
  if (flakeIssue && !(await memory.hasHandledIssue(flakeIssue.id))) {
    return { status: "discovered", issue: flakeIssue, candidateCount: candidates.length + 1, errors };
  }

  const depsRes = await detectDependencyIssues(config);
  if (depsRes.error) {
    errors.push(depsRes.error);
  }
  if (depsRes.issue && !(await memory.hasHandledIssue(depsRes.issue.id))) {
    return { status: "discovered", issue: depsRes.issue, candidateCount: candidates.length + 1, errors };
  }

  const driftIssue = await detectDocsDrift(config);
  if (driftIssue && !(await memory.hasHandledIssue(driftIssue.id))) {
    return { status: "discovered", issue: driftIssue, candidateCount: candidates.length + 1, errors };
  }

  if (config.shift.scanLocal) {
    for (const issue of scanLocalIssues(config.targetRepo)) {
      if (!(await memory.hasHandledIssue(issue.id))) {
        return { status: "discovered", issue, candidateCount: candidates.length + 1, errors };
      }
    }
  }
  return { status: "idle", issue: null, candidateCount: candidates.length, errors };
}

function parsePorcelainPaths(stdout) {
  return stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => ({ code: line.slice(0, 2), file: line.slice(3).trim() }));
}

async function git(targetRepo, args, env) {
  return runProcess("git", ["-C", targetRepo, ...args], { cwd: targetRepo, env, timeoutMs: 30_000 });
}

/** Verify clean working tree and create (or checkout/reset) the fix branch for the issue. */
export async function prepareFixBranch(targetRepo, issueId, env = process.env, options = {}) {
  const inRepo = await git(targetRepo, ["rev-parse", "--is-inside-work-tree"], env);
  if (!inRepo.ok) {
    return { ok: false, reason: "Target directory is not a git repository" };
  }
  const hasHead = await git(targetRepo, ["rev-parse", "--verify", "HEAD"], env);
  if (!hasHead.ok) {
    return { ok: false, reason: "Target repository has no initial commit yet" };
  }

  const branchRes = await git(targetRepo, ["rev-parse", "--abbrev-ref", "HEAD"], env);
  const currentBranch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : "main";
  const slug = issueId.toLowerCase().replaceAll(/[^a-z0-9._-]+/g, "-").replaceAll(/^-|-$/g, "").slice(0, 48) || "issue";
  const branch = options.targetBranch || `night-shift/${slug}`;

  if (currentBranch === branch) {
    // Resuming after a mid-step crash on this issue's own branch: reset partial edits before retrying Tirion.
    await cleanupFailedBranchChanges(targetRepo, null, env);
    const hasMain = await git(targetRepo, ["rev-parse", "--verify", "main"], env);
    return { ok: true, baseBranch: hasMain.ok ? "main" : "master", branch };
  }

  const dirty = await git(targetRepo, ["status", "--porcelain", "--", ".", ...EXCLUDED_GIT_PATHS], env);
  if (!dirty.ok || dirty.stdout.trim().length > 0) {
    return { ok: false, reason: "Target repository has uncommitted local changes" };
  }

  if (options.targetBranch) {
    let checkout = await git(targetRepo, ["checkout", branch], env);
    if (!checkout.ok) {
      await git(targetRepo, ["fetch", "origin", branch], env);
      checkout = await git(targetRepo, ["checkout", "-B", branch, `origin/${branch}`], env);
    }
    if (!checkout.ok) {
      return { ok: false, reason: `Failed to checkout PR branch ${branch}: ${checkout.stderr.trim()}` };
    }
    return { ok: true, baseBranch: currentBranch, branch };
  }

  const checkout = await git(targetRepo, ["checkout", "-B", branch], env);
  if (!checkout.ok) {
    return { ok: false, reason: `Failed to create branch ${branch}: ${checkout.stderr.trim()}` };
  }
  return { ok: true, baseBranch: currentBranch, branch };
}

/** Build child env and CLI flags for headless Tirion execution. */
export function buildTirionInvocation(config, promptText) {
  const tirionSeconds = Math.max(30, Math.floor(config.tirionTimeoutMs / 1000) - 15);
  const args = [
    "--in-process",
    "--mode",
    "build",
    "--access",
    "workspace",
    "--timeout",
    String(tirionSeconds),
    "--extra-instructions",
    "Night Shift handles test execution and git commits after you finish. Do not run git log, git show, git diff, or search unrelated history. Use the provided code context to edit only the target file(s) with minimal changes via apply_patch (with operations as a native JSON array matching exact source text). Strictly preserve existing runtime behavior and edge cases (replace flagged backtracking regexes with simple O(n) string loops/slices rather than deleting logic or writing another regex), then reply briefly without running npm test or git commit.",
  ];
  if (config.env.TIRION_REASONING_EFFORT) {
    args.push("--reasoning-effort", config.env.TIRION_REASONING_EFFORT);
  }
  args.push("--prompt", promptText);
  const env = { ...config.env };

  if (config.modelSpec.startsWith("ollama:")) {
    env.TIRION_BUILD_PROVIDER_PROFILE = env.TIRION_BUILD_PROVIDER_PROFILE || "ollama";
    env.TIRION_BUILD_BASE_MODEL = env.TIRION_BUILD_BASE_MODEL || config.modelSpec.slice("ollama:".length);
    env.OLLAMA_NUM_CTX = env.OLLAMA_NUM_CTX || "32768";
    if (env.OPENAI_BASE_URL?.startsWith("http://")) {
      delete env.OPENAI_BASE_URL;
      delete env.OPENAI_API_KEY;
    }
  }
  return { args, env };
}

/** Invoke Tirion CLI in headless --prompt mode inside the target repository. */
export async function invokeTirion(config, promptText) {
  if (config.shift.dryRun) {
    return { ok: true, dryRun: true, status: "dry_run", stdout: "Dry run skipped tirion invocation", stderr: "" };
  }
  const { args, env } = buildTirionInvocation(config, promptText);
  const result = await runProcess(config.tirionBin, args, {
    cwd: config.targetRepo,
    env,
    timeoutMs: config.tirionTimeoutMs,
  });
  if (!result.ok && result.errorCode === "ENOENT") {
    return {
      ok: false,
      dryRun: false,
      status: "tirion_unavailable",
      stdout: result.stdout,
      stderr: `Tirion CLI ('${config.tirionBin}') not found on PATH. Install it from https://tirioncode.com or set TIRION_BIN.`,
    };
  }
  const failureDetail = result.stderr.trim() || result.stdout.trim() || `Tirion exited with code ${result.code}`;
  return {
    ok: result.ok,
    dryRun: false,
    status: result.ok ? "applied" : "tirion_failed",
    stdout: result.stdout,
    stderr: result.ok ? result.stderr : failureDetail,
  };
}

export async function cleanupFailedBranchChanges(targetRepo, baseBranch, env) {
  const status = await git(targetRepo, ["status", "--porcelain", "--", ".", ...EXCLUDED_GIT_PATHS], env);
  for (const entry of parsePorcelainPaths(status.stdout)) {
    if (entry.code === "??") {
      rmSync(path.join(targetRepo, entry.file), { recursive: true, force: true });
    }
  }
  await git(targetRepo, ["checkout", "--", "."], env);
  if (baseBranch && baseBranch !== "HEAD") {
    await git(targetRepo, ["checkout", baseBranch], env);
  }
}

/** List uncommitted workspace paths modified on the active branch. */
export async function listChangedFiles(targetRepo, env = process.env) {
  const diffStatus = await git(targetRepo, ["status", "--porcelain", "--", ".", ...EXCLUDED_GIT_PATHS], env);
  return parsePorcelainPaths(diffStatus.stdout).map((item) => item.file);
}

/** Verify tests and SonarQube quality gate before committing changes on the fix branch. */
export async function verifyAndFinalizeFix(config, branchInfo, issue, fetchImpl = fetch) {
  if (config.shift.dryRun) {
    if (branchInfo.baseBranch && branchInfo.baseBranch !== "HEAD") {
      await git(config.targetRepo, ["checkout", branchInfo.baseBranch], config.env);
    }
    return { passed: true, committed: false, gateStatus: "DRY_RUN", changedFiles: [], prUrl: "" };
  }

  const changedFiles = await listChangedFiles(config.targetRepo, config.env);

  if (changedFiles.length === 0) {
    await cleanupFailedBranchChanges(config.targetRepo, branchInfo.baseBranch, config.env);
    return { passed: false, committed: false, gateStatus: "NO_CHANGES", changedFiles: [], reason: "Tirion produced no file changes" };
  }

  const requiredRuns = issue.source === "flaky-test" ? Math.max(2, config.flaky.runs) : 1;
  const testResult = await runTestSuite(config, requiredRuns);
  if (!testResult.skipped && testResult.failedRuns > 0) {
    await cleanupFailedBranchChanges(config.targetRepo, branchInfo.baseBranch, config.env);
    const first = testResult.failures[0];
    return {
      passed: false,
      committed: false,
      gateStatus: "TESTS_FAILED",
      changedFiles,
      reason: `Tests failed (${testResult.passedRuns}/${testResult.totalRuns} passed, exit ${first.code}): ${first.snippet}`,
    };
  }

  const sonarGate = await fetchSonarQualityGate(config.sonar, fetchImpl);
  if (sonarGate.configured && sonarGate.status !== "OK" && sonarGate.status !== "NONE") {
    await cleanupFailedBranchChanges(config.targetRepo, branchInfo.baseBranch, config.env);
    return {
      passed: false,
      committed: false,
      gateStatus: sonarGate.status,
      changedFiles,
      reason: `SonarQube quality gate status is ${sonarGate.status}`,
    };
  }

  await git(config.targetRepo, ["add", "-A", "--", ".", ...EXCLUDED_GIT_PATHS], config.env);
  const commitMsg = `fix(night-shift): resolve ${issue.id} - ${issue.title.slice(0, 60)}`;
  const commitRes = await git(config.targetRepo, ["commit", "-m", commitMsg], config.env);
  if (!commitRes.ok) {
    await cleanupFailedBranchChanges(config.targetRepo, branchInfo.baseBranch, config.env);
    return {
      passed: false,
      committed: false,
      gateStatus: "COMMIT_FAILED",
      changedFiles,
      reason: `Git commit failed: ${commitRes.stderr.trim()}`,
    };
  }

  let prUrl = issue.url || "";
  if (issue.source === "pr-babysitter") {
    if (config.prBabysitter?.pushFixes || config.github.openPr) {
      await git(config.targetRepo, ["push", "origin", branchInfo.branch], config.env);
    }
  } else if (config.github.openPr && config.github.repo) {
    const pushRes = await git(config.targetRepo, ["push", "-u", "origin", branchInfo.branch], config.env);
    if (pushRes.ok) {
      const prRes = await runProcess(
        "gh",
        [
          "pr",
          "create",
          "--draft",
          "--repo",
          config.github.repo,
          "--title",
          commitMsg,
          "--body",
          `Automated Night Shift fix for ${issue.id} via Omega + Tirion.\n\nChanged files: ${changedFiles.join(", ")}`,
        ],
        { cwd: config.targetRepo, env: config.env, timeoutMs: 30_000 }
      );
      if (prRes.ok) {
        prUrl = prRes.stdout.trim();
      }
    }
  }

  if (branchInfo.baseBranch && branchInfo.baseBranch !== "HEAD") {
    await git(config.targetRepo, ["checkout", branchInfo.baseBranch], config.env);
  }

  return {
    passed: true,
    committed: true,
    gateStatus: sonarGate.configured ? sonarGate.status : (requiredRuns > 1 ? `STREAK_${requiredRuns}_PASS` : "LOCAL_PASS"),
    changedFiles,
    prUrl,
  };
}
