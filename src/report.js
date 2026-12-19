import { writeFileSync } from "node:fs";
import path from "node:path";
import { readShiftEvents } from "./logger.js";

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0m";
  }
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** Build an honest, human-readable Morning Report from run logs, workflow runs, and memory. */
export async function generateMorningReport({ config, memory, runsStore, fetchImpl = fetch }) {
  const events = readShiftEvents(config.runsDir);
  const outcomes = await memory.listOutcomes();
  const workflowRuns = await runsStore.list();

  const resolved = outcomes.filter((item) => item.metadata?.status === "resolved");
  const flakyFixed = resolved.filter((item) => item.metadata?.source === "flaky-test");
  const docsUpdated = resolved.filter((item) => item.metadata?.source === "docs-drift");
  const depsUpdated = resolved.filter((item) => item.metadata?.source === "dependency-watch");
  const prsFixed = resolved.filter((item) => item.metadata?.source === "pr-babysitter");
  const specialSources = new Set(["flaky-test", "docs-drift", "dependency-watch", "pr-babysitter"]);
  const issuesResolved = resolved.filter((item) => !specialSources.has(item.metadata?.source));
  const attention = outcomes.filter((item) => item.metadata?.status !== "resolved");
  const recoveries = events.filter((ev) => ev.type === "shift.resumed");
  const cycles = events.filter((ev) => ev.type === "cycle.completed");

  const firstTs = events[0]?.timestamp ? Date.parse(events[0].timestamp) : Date.now();
  const lastTs = events.at(-1)?.timestamp ? Date.parse(events.at(-1).timestamp) : Date.now();
  const durationLabel = formatDuration(lastTs - firstTs);

  const lines = [
    "# Morning Report · g-resolver Night Shift",
    "",
    `Generated: ${new Date().toISOString()}`,
    `Window: ${durationLabel} (${cycles.length} cycles, ${workflowRuns.length} Omega workflow runs)`,
    "",
    "## Summary",
    `- Issues & tech debt resolved: ${issuesResolved.length}`,
    `- Pull requests fixed: ${prsFixed.length}`,
    `- Flaky tests fixed: ${flakyFixed.length}`,
    `- Dependencies updated: ${depsUpdated.length}`,
    `- Docs drift updated: ${docsUpdated.length}`,
    `- Resolved & gated total: ${resolved.length}`,
    `- Needs your attention: ${attention.length}`,
    `- Crash recoveries (pull-the-plug): ${recoveries.length}`,
    "",
  ];

  if (resolved.length > 0) {
    lines.push("## What Got Fixed");
    for (const item of resolved) {
      lines.push(`- ${item.content}`);
    }
    lines.push("");
  }

  if (recoveries.length > 0) {
    lines.push("## Crash & Recovery Log");
    for (const rec of recoveries) {
      lines.push(`- ${rec.timestamp}: ${rec.message}`);
    }
    lines.push("");
  }

  lines.push("## Needs You / Honest Failures");
  if (attention.length === 0) {
    lines.push("- Nothing blocked or failed overnight.");
  } else {
    for (const item of attention) {
      lines.push(`- ${item.content}`);
    }
  }
  lines.push("");

  const markdown = lines.join("\n");
  const reportPath = path.join(config.runsDir, "morning-report.md");
  writeFileSync(reportPath, markdown, "utf8");

  if (config.webhookUrl) {
    const body = config.webhookUrl.includes("discord.com")
      ? { content: markdown.slice(0, 1900) }
      : { text: markdown.slice(0, 3900) };
    try {
      await fetchImpl(config.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      process.stderr.write(`[report] morning webhook failed: ${error.message}\n`);
    }
  }

  return { reportPath, markdown, stats: { resolved: resolved.length, attention: attention.length, recoveries: recoveries.length } };
}
