import { mkdirSync } from "node:fs";
import path from "node:path";
import { SqliteMemoryStore } from "@future-agi/omega-core";

/** Open workspace-scoped Omega SQLite memory for tracking handled issues and lessons. */
export async function openNightShiftMemory(memoryDbPath, workspaceId) {
  mkdirSync(path.dirname(memoryDbPath), { recursive: true });
  const store = await SqliteMemoryStore.open(memoryDbPath);

  async function listOutcomes() {
    const records = await store.list("workspace", { workspaceId });
    return records.filter((record) => record.tags.includes("night-shift-outcome"));
  }

  async function hasHandledIssue(issueKey) {
    const outcomes = await listOutcomes();
    return outcomes.some((record) => record.metadata?.issueKey === issueKey);
  }

  async function recallContext(queryText, limit = 5) {
    const results = await store.search({
      text: queryText,
      scopes: ["workspace"],
      workspaceId,
      limit,
    });
    return results.map((hit) => hit.record.content);
  }

  async function recordOutcome({ issueKey, source = "issue", status, summary, branch = "", gateStatus = "unknown" }) {
    const importance = status === "resolved" ? 0.8 : 0.9;
    return store.put({
      scope: "workspace",
      workspaceId,
      kind: "episodic",
      content: `${issueKey} [${status}] (source=${source}, gate=${gateStatus}${branch ? `, branch=${branch}` : ""}): ${summary}`,
      tags: ["night-shift-outcome", issueKey, source, status],
      importance,
      metadata: { issueKey, source, status, branch, gateStatus },
    });
  }

  return {
    store,
    listOutcomes,
    hasHandledIssue,
    recallContext,
    recordOutcome,
    close: () => store.close(),
  };
}
