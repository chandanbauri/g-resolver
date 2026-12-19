import { spawn } from "node:child_process";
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

/** Query open GitHub issues (excluding pull requests) via REST API. */
export async function fetchGithubIssues(github, fetchImpl = fetch) {
  if (!github.repo) {
    return { issues: [], error: null };
  }
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "g-resolver-night-shift",
  };
  if (github.token) {
    headers.Authorization = `Bearer ${github.token}`;
  }
  const url = `https://api.github.com/repos/${github.repo}/issues?state=open&per_page=10`;
  try {
    const res = await fetchImpl(url, { headers });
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
      const match = /\b(TODO|FIXME)\b[:\s]*(.+)$/i.exec(lines[i]);
      if (match) {
        const lineNo = i + 1;
        found.push({
          id: `local-${relPath.replaceAll(/[^a-zA-Z0-9]+/g, "-")}-${lineNo}`,
          source: "local-scan",
          title: `${match[1].toUpperCase()}: ${match[2].trim()}`,
          severity: match[1].toUpperCase() === "FIXME" ? "MAJOR" : "MINOR",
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

/** Discover the next unhandled issue across SonarQube, GitHub, and local backlog/scans. */
export async function discoverNextIssue(config, memory, fetchImpl = fetch) {
  const errors = [];
  const candidates = [];

  const sonarRes = await fetchSonarIssues(config.sonar, fetchImpl);
  if (sonarRes.error) {
    errors.push(sonarRes.error);
  }
  candidates.push(...sonarRes.issues);

  const ghRes = await fetchGithubIssues(config.github, fetchImpl);
  if (ghRes.error) {
    errors.push(ghRes.error);
  }
  candidates.push(...ghRes.issues);

  if (config.shift.scanLocal && candidates.length === 0) {
    candidates.push(...scanLocalIssues(config.targetRepo));
  }

  for (const issue of candidates) {
    if (!(await memory.hasHandledIssue(issue.id))) {
      return { status: "discovered", issue, candidateCount: candidates.length, errors };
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

/** Verify clean working tree and create (or reset on retry) an isolated fix branch for the issue. */
export async function prepareFixBranch(targetRepo, issueId, env = process.env) {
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
  const branch = `night-shift/${slug}`;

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

  const checkout = await git(targetRepo, ["checkout", "-B", branch], env);
  if (!checkout.ok) {
    return { ok: false, reason: `Failed to create branch ${branch}: ${checkout.stderr.trim()}` };
  }
  return { ok: true, baseBranch: currentBranch, branch };
}

/** Invoke Tirion CLI in headless --prompt mode inside the target repository. */
export async function invokeTirion(config, promptText) {
  if (config.shift.dryRun) {
    return { ok: true, dryRun: true, status: "dry_run", stdout: "Dry run skipped tirion invocation", stderr: "" };
  }
  const result = await runProcess(config.tirionBin, ["--prompt", promptText], {
    cwd: config.targetRepo,
    env: config.env,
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

/** Verify tests and SonarQube quality gate before committing changes on the fix branch. */
export async function verifyAndFinalizeFix(config, branchInfo, issue, fetchImpl = fetch) {
  if (config.shift.dryRun) {
    if (branchInfo.baseBranch && branchInfo.baseBranch !== "HEAD") {
      await git(config.targetRepo, ["checkout", branchInfo.baseBranch], config.env);
    }
    return { passed: true, committed: false, gateStatus: "DRY_RUN", changedFiles: [], prUrl: "" };
  }

  const diffStatus = await git(config.targetRepo, ["status", "--porcelain", "--", ".", ...EXCLUDED_GIT_PATHS], config.env);
  const changedFiles = parsePorcelainPaths(diffStatus.stdout).map((item) => item.file);

  if (changedFiles.length === 0) {
    await cleanupFailedBranchChanges(config.targetRepo, branchInfo.baseBranch, config.env);
    return { passed: false, committed: false, gateStatus: "NO_CHANGES", changedFiles: [], reason: "Tirion produced no file changes" };
  }

  const testResult = await runProcess(config.testCmd.command, config.testCmd.args, {
    cwd: config.targetRepo,
    env: config.env,
    timeoutMs: 180_000,
  });
  if (!testResult.ok) {
    await cleanupFailedBranchChanges(config.targetRepo, branchInfo.baseBranch, config.env);
    return {
      passed: false,
      committed: false,
      gateStatus: "TESTS_FAILED",
      changedFiles,
      reason: `Tests failed (exit ${testResult.code}): ${(testResult.stderr || testResult.stdout).slice(-400)}`,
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

  let prUrl = "";
  if (config.github.openPr && config.github.repo) {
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
    gateStatus: sonarGate.configured ? sonarGate.status : "LOCAL_PASS",
    changedFiles,
    prUrl,
  };
}
