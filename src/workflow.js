import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  SqliteOmegaDurableTaskJournalStore,
  SqliteWorkflowRunStore,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY,
  agentStep,
  createWorkflowCheckpointer,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowEdge,
} from "@future-agi/omega-core";
import { agent, createOmega, tool } from "@future-agi/omega-sdk";
import {
  cleanupFailedBranchChanges,
  discoverNextIssue,
  invokeTirion,
  listChangedFiles,
  prepareFixBranch,
  runTestSuite,
  verifyAndFinalizeFix,
} from "./integrations.js";
import { buildModelProvider } from "./providers.js";

function extractLastJsonObject(text) {
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  let lastValid = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"' && depth > 0) {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) {
        start = i;
      }
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        try {
          lastValid = JSON.parse(text.slice(start, i + 1));
        } catch {
          // Continue scanning for a valid JSON object block.
        }
        start = -1;
      }
    }
  }
  return lastValid;
}

function readTargetSnippet(targetRepo, filePath, lineNumber) {
  if (!targetRepo || !filePath) {
    return "";
  }
  const repoRoot = path.resolve(targetRepo);
  const fullPath = path.resolve(repoRoot, filePath);
  if (fullPath !== repoRoot && !fullPath.startsWith(`${repoRoot}${path.sep}`)) {
    return "";
  }
  if (!existsSync(fullPath)) {
    return "";
  }
  try {
    const lines = readFileSync(fullPath, "utf8").split("\n");
    const center = Number.isInteger(lineNumber) && lineNumber > 0 ? lineNumber : 1;
    const start = Math.max(1, center - 4);
    const end = Math.min(lines.length, center + 4);
    return `Code context (${filePath} lines ${start}-${end}):\n\`\`\`\n${lines.slice(start - 1, end).join("\n")}\n\`\`\``;
  } catch {
    return "";
  }
}

/** Parse triage agent output into a structured fix brief grounded with the concrete issue details. */
export function parseTriageDecision(triageContent, issue, targetRepo = "") {
  const snippet = readTargetSnippet(targetRepo, issue?.file, issue?.line);
  const groundedHeader = [
    `Fix ${issue.source} issue ${issue.id}: ${issue.title}.`,
    issue.file ? `Target file: ${issue.file}${issue.line ? `:${issue.line}` : ""}.` : "",
    issue.details ? `Details: ${issue.details}` : "",
    snippet,
    "Use your tools to edit only the target file(s) minimally while strictly preserving exact runtime behavior and edge cases (never drop existing normalization or validation logic), then reply briefly without running test suites (the verification gate runs tests after you exit).",
  ]
    .filter(Boolean)
    .join("\n");

  const text = typeof triageContent === "string" ? triageContent : JSON.stringify(triageContent ?? "");
  const parsed = extractLastJsonObject(text);
  if (parsed && typeof parsed.safeToAutoFix === "boolean") {
    const extra = typeof parsed.fixPrompt === "string" ? parsed.fixPrompt.trim() : "";
    const fixPrompt = extra ? `${groundedHeader}\nTriage guidance: ${extra}` : groundedHeader;
    return {
      safeToAutoFix: parsed.safeToAutoFix,
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      fixPrompt,
    };
  }
  return { safeToAutoFix: true, reason: "Proceeding with scoped fix brief", fixPrompt: groundedHeader };
}

/** Build the Omega app, agents, workflow graph, and SQLite checkpointer. */
export async function createNightShiftRuntime({ config, memory, logger, fetchImpl = fetch, hooks = {} }) {
  mkdirSync(config.stateDir, { recursive: true });

  const runsStore = await SqliteWorkflowRunStore.open(config.runsDbPath);
  const journalStore = await SqliteOmegaDurableTaskJournalStore.open(config.journalDbPath);
  const checkpointer = createWorkflowCheckpointer({
    store: runsStore,
    durability: "sync",
    maxCheckpoints: 20,
  });

  const provider = hooks.provider ?? buildModelProvider(config.modelSpec, config.env);

  const recallHistoryTool = tool({
    name: "recall_issue_history",
    description: "Search past Night Shift outcomes and lessons in Omega memory.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true },
    execute: async ({ query }) => {
      const notes = await memory.recallContext(query, 5);
      return { notes };
    },
  });

  const triageAgent = agent({
    id: "triage",
    name: "Triage Scout",
    model: provider.id,
    tools: [recallHistoryTool],
    instructions:
      "You are the Night Shift Triage Scout. Call recall_issue_history once to check past runs (empty notes [] simply means a new issue, so still approve safe fixes). Code smells (including SonarQube regex/complexity rules), bug fixes, flaky tests, dependency updates, PR check fixes, and docs drift are safe (safeToAutoFix: true). Set safeToAutoFix: false only for destructive database migrations, secret/auth changes, or irreversible infra edits. In fixPrompt, specify the exact runtime behavior and edge cases to preserve; for regex backtracking/complexity rules, explicitly ask Tirion to replace the regex with simple O(n) string logic (such as trimming in a loop) rather than rewriting another regex. Reply with one JSON object: {\"safeToAutoFix\": boolean, \"reason\": string, \"fixPrompt\": string}.",
  });

  const reviewerAgent = agent({
    id: "reviewer",
    name: "Gatekeeper Reviewer",
    model: provider.id,
    tools: [],
    instructions:
      "You are the Night Shift Gatekeeper Reviewer. Write a concise 2-sentence morning handover note based strictly on the provided Apply, Gate, Passed, and Reason fields. If Passed is true, clearly state that verification passed and the branch is ready for human merge approval; only report a failure when Passed is false or Apply did not succeed, and never invent missing details.",
  });

  const discoverTool = tool({
    name: "discover_issue",
    description: "Find the next unhandled SonarQube, GitHub, or local backlog issue.",
    annotations: { readOnly: true },
    inputSchema: {
      type: "object",
      properties: {
        issue: { type: "object", additionalProperties: true },
      },
      additionalProperties: true,
    },
    execute: async (input) => {
      if (input?.issue) {
        logger.log("step.discover", `Using targeted issue ${input.issue.id}`, { issueId: input.issue.id });
        return { status: "discovered", issue: input.issue, candidateCount: 1, errors: [] };
      }
      const discovery = await discoverNextIssue(config, memory, fetchImpl);
      if (discovery.errors.length > 0) {
        logger.log("discover.warning", discovery.errors.join("; "), { errors: discovery.errors });
      }
      if (discovery.status === "discovered") {
        logger.log("step.discover", `Picked ${discovery.issue.source} issue ${discovery.issue.id}: ${discovery.issue.title}`, {
          issueId: discovery.issue.id,
          source: discovery.issue.source,
        });
      } else {
        logger.log("step.discover", "No open issues found; cycle idle", { candidateCount: discovery.candidateCount });
      }
      return discovery;
    },
  });

  const applyFixTool = tool({
    name: "apply_tirion_fix",
    description: "Prepare an isolated branch and invoke Tirion in headless --prompt mode.",
    annotations: { idempotent: true },
    inputSchema: {
      type: "object",
      properties: {
        issue: { type: "object" },
        triageContent: {},
      },
      required: ["issue"],
    },
    execute: async ({ issue, triageContent }) => {
      const decision = parseTriageDecision(triageContent, issue, config.targetRepo);
      if (!decision.safeToAutoFix) {
        logger.log("step.apply_fix", `Skipped unsafe issue ${issue.id}: ${decision.reason}`, { issueId: issue.id });
        return { status: "skipped_unsafe", branch: "", baseBranch: "", reason: decision.reason };
      }

      if (config.shift.dryRun) {
        logger.log("step.apply_fix", `Dry-run planned fix for ${issue.id}`, { issueId: issue.id });
        return { status: "dry_run", ok: true, branch: "", baseBranch: "", reason: "Dry run mode" };
      }

      const branchInfo = await prepareFixBranch(config.targetRepo, issue.id, config.env, {
        targetBranch: issue.prBranch || undefined,
      });
      if (!branchInfo.ok) {
        logger.log("step.apply_fix", `Blocked before editing ${issue.id}: ${branchInfo.reason}`, { issueId: issue.id });
        return { status: "blocked", branch: "", baseBranch: "", reason: branchInfo.reason };
      }

      if (hooks.beforeTirion) {
        await hooks.beforeTirion({ issue, branchInfo, decision });
      }

      logger.log("step.apply_fix", `Handing ${issue.id} to Tirion on branch ${branchInfo.branch}`, {
        issueId: issue.id,
        branch: branchInfo.branch,
      });
      let tirionRes = await invokeTirion(config, decision.fixPrompt);
      if (tirionRes.ok && !tirionRes.dryRun) {
        const changedFiles = await listChangedFiles(config.targetRepo, config.env);
        if (changedFiles.length === 0) {
          logger.log("step.apply_fix", `Tirion left ${issue.id} unchanged; requesting concrete patch retry`, {
            issueId: issue.id,
          });
          tirionRes = await invokeTirion(
            config,
            `${decision.fixPrompt}\nIMPORTANT: Your previous attempt exited without modifying any file. You MUST call apply_patch on ${issue.file || "the target file"} now with a working edit that preserves exact existing behavior.`
          );
        } else {
          const testCheck = await runTestSuite(config, 1);
          if (!testCheck.skipped && testCheck.failedRuns > 0) {
            const firstFailure = testCheck.failures[0];
            const currentSnippet = readTargetSnippet(config.targetRepo, issue?.file, issue?.line);
            logger.log("step.apply_fix", `Tests failed after first edit for ${issue.id}; attempting repair retry`, {
              issueId: issue.id,
            });
            tirionRes = await invokeTirion(
              config,
              [
                `Your previous edit broke tests: ${firstFailure.snippet}`,
                currentSnippet ? `Current file on disk:\n${currentSnippet}` : "",
                decision.fixPrompt,
                `Update ${issue.file || "the target file"} so tests pass while still fixing the issue.`,
              ]
                .filter(Boolean)
                .join("\n")
            );
          }
        }
      }
      return {
        status: tirionRes.status,
        ok: tirionRes.ok,
        branch: branchInfo.branch,
        baseBranch: branchInfo.baseBranch,
        reason: tirionRes.stderr || "",
      };
    },
  });

  const verifyGateTool = tool({
    name: "verify_and_gate",
    description: "Run tests and SonarQube quality gate; commit only when green.",
    annotations: { idempotent: true },
    inputSchema: {
      type: "object",
      properties: {
        issue: { type: "object" },
        applyResult: { type: "object" },
      },
      required: ["issue", "applyResult"],
    },
    execute: async ({ issue, applyResult }) => {
      if (applyResult.status !== "applied" && applyResult.status !== "dry_run") {
        if (applyResult.baseBranch) {
          await cleanupFailedBranchChanges(config.targetRepo, applyResult.baseBranch, config.env);
        }
        logger.log("step.verify_gate", `Gate skipped for ${issue.id} (${applyResult.status})`, {
          issueId: issue.id,
          status: applyResult.status,
        });
        return {
          passed: false,
          committed: false,
          gateStatus: String(applyResult.status || "SKIPPED").toUpperCase(),
          changedFiles: [],
          prUrl: "",
          reason: applyResult.reason || applyResult.status,
        };
      }

      const result = await verifyAndFinalizeFix(
        config,
        { branch: applyResult.branch, baseBranch: applyResult.baseBranch },
        issue,
        fetchImpl
      );
      logger.log("step.verify_gate", `Gate ${result.passed ? "PASSED" : "FAILED"} for ${issue.id} (${result.gateStatus})`, {
        issueId: issue.id,
        ...result,
      });
      return result;
    },
  });

  const recordOutcomeTool = tool({
    name: "record_outcome",
    description: "Persist the cycle outcome into Omega SQLite memory.",
    annotations: { idempotent: true },
    inputSchema: {
      type: "object",
      properties: {
        issue: { type: "object" },
        applyResult: { type: "object" },
        gateResult: { type: "object" },
        reviewNote: {},
      },
      required: ["issue", "applyResult", "gateResult"],
    },
    execute: async ({ issue, applyResult, gateResult, reviewNote }) => {
      const resolved = Boolean(gateResult.passed);
      const status = resolved ? "resolved" : "needs_attention";
      const summary = gateResult.reason || (typeof reviewNote === "string" ? reviewNote.slice(0, 240) : "Completed");
      await memory.recordOutcome({
        issueKey: issue.id,
        source: issue.source || "issue",
        status,
        summary,
        branch: applyResult.branch || "",
        gateStatus: gateResult.gateStatus || "UNKNOWN",
      });
      logger.log("step.record", `Recorded ${issue.id} as ${status}`, {
        issueId: issue.id,
        status,
        branch: applyResult.branch || "",
        gateStatus: gateResult.gateStatus,
      });
      return {
        issueId: issue.id,
        status,
        branch: applyResult.branch || "",
        gateStatus: gateResult.gateStatus,
        changedFiles: gateResult.changedFiles || [],
        prUrl: gateResult.prUrl || "",
        reason: gateResult.reason || "",
      };
    },
  });

  const app = createOmega({
    providers: provider.id === "echo" ? [] : [provider],
    agents: [triageAgent, reviewerAgent],
    journal: { store: journalStore, runId: config.workspaceId },
  });

  const workflow = defineWorkflow({
    id: "g-resolver-night-shift",
    name: "g-resolver Night Shift Workflow",
    steps: [
      inputStep("start"),
      toolStep("discover", discoverTool, { inputFrom: "input" }),
      agentStep("triage", triageAgent, {
        input:
          "Triage issue {{nodes.discover.content.issue.id}} ({{nodes.discover.content.issue.source}}, severity={{nodes.discover.content.issue.severity}}): {{nodes.discover.content.issue.title}}. Details: {{nodes.discover.content.issue.details}}. Call recall_issue_history first, then reply with JSON { safeToAutoFix, reason, fixPrompt }.",
      }),
      toolStep("apply_fix", applyFixTool, {
        arguments: {
          issue: "{{nodes.discover.content.issue}}",
          triageContent: "{{nodes.triage.content}}",
        },
      }),
      toolStep("verify_gate", verifyGateTool, {
        arguments: {
          issue: "{{nodes.discover.content.issue}}",
          applyResult: "{{nodes.apply_fix.content}}",
        },
      }),
      agentStep("reviewer", reviewerAgent, {
        input:
          "Summarize Night Shift result for {{nodes.discover.content.issue.id}} ({{nodes.discover.content.issue.title}}). Facts only: Apply={{nodes.apply_fix.content.status}}, Gate={{nodes.verify_gate.content.gateStatus}}, Passed={{nodes.verify_gate.content.passed}}, Reason={{nodes.verify_gate.content.reason}}.",
      }),
      toolStep("record", recordOutcomeTool, {
        arguments: {
          issue: "{{nodes.discover.content.issue}}",
          applyResult: "{{nodes.apply_fix.content}}",
          gateResult: "{{nodes.verify_gate.content}}",
          reviewNote: "{{nodes.reviewer.content}}",
        },
      }),
      outputStep("final"),
    ],
    edges: [
      workflowEdge("start", "discover"),
      workflowEdge("discover", "final", {
        kind: "branch",
        condition: { path: "output.content.status", equals: "idle" },
      }),
      workflowEdge("discover", "triage", {
        kind: "branch",
        condition: { path: "output.content.status", equals: "discovered" },
      }),
      workflowEdge("triage", "apply_fix"),
      workflowEdge("apply_fix", "verify_gate"),
      workflowEdge("verify_gate", "reviewer"),
      workflowEdge("reviewer", "record"),
      workflowEdge("record", "final"),
    ],
  });

  /** Find workflow runs interrupted mid-flight (stopped before terminal phase). */
  async function findInterruptedRun() {
    const failed = await runsStore.list("failed");
    return failed.find(
      (record) =>
        record.metadata?.[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY] !== undefined &&
        typeof record.metadata?.threadId === "string"
    );
  }

  /** Run a new Night Shift cycle or resume an interrupted thread from its last saved checkpoint. */
  async function runOrResumeCycle(cycleInput = {}) {
    const interrupted = await findInterruptedRun();
    const resuming = interrupted !== undefined;
    const threadId = resuming ? interrupted.metadata.threadId : cycleInput.threadId || `shift-${Date.now()}`;

    if (resuming) {
      const lastCheckpoint = interrupted.run.checkpoints.at(-1);
      logger.log("shift.resumed", `Resumed interrupted thread ${threadId} from superstep ${lastCheckpoint?.superstep ?? "?"}`, {
        threadId,
        previousRunId: interrupted.id,
        resumedFromSuperstep: lastCheckpoint?.superstep ?? null,
        completedNodeIds: lastCheckpoint?.completedNodeIds ?? [],
        nextNodeIds: lastCheckpoint?.nextNodeIds ?? [],
      });
    } else {
      logger.log("cycle.started", `Starting Night Shift thread ${threadId}`, { threadId });
    }

    const onEvent = (event) => {
      if (event.kind === "workflow.checkpointed") {
        logger.log("workflow.checkpointed", `Checkpoint superstep ${event.superstep} saved (${threadId})`, {
          threadId,
          superstep: event.superstep,
          workflowRunId: event.workflowRunId,
        });
      }
      hooks.onEvent?.(event);
    };

    const runInput = resuming ? interrupted.input.input : cycleInput.issue ? { issue: cycleInput.issue } : {};
    const result = await app.runWorkflow(workflow, runInput, {
      threadId,
      checkpointer,
      onEvent,
    });

    const outcome = result.output?.content ?? result.output;
    logger.log("cycle.completed", `Completed thread ${threadId} with status ${result.status}`, {
      threadId,
      status: result.status,
      supersteps: result.supersteps,
      resumed: resuming,
      output: outcome,
    });

    return { threadId, resumed: resuming, outcome, result };
  }

  return {
    app,
    workflow,
    runsStore,
    checkpointer,
    findInterruptedRun,
    runOrResumeCycle,
    close: () => {
      journalStore.close();
      runsStore.close();
    },
  };
}
