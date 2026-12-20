#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { createShiftLogger } from "./logger.js";
import { generateMorningReport } from "./report.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const [subcommand = "once", ...rest] = argv;
  const opts = { command: subcommand, hours: undefined, intervalMs: undefined, maxCycles: undefined, dryRun: undefined };
  let i = 0;
  while (i < rest.length) {
    const arg = rest[i];
    if (arg === "--hours" && rest[i + 1]) {
      opts.hours = Number(rest[i + 1]);
      i += 2;
    } else if (arg === "--interval-ms" && rest[i + 1]) {
      opts.intervalMs = Number(rest[i + 1]);
      i += 2;
    } else if (arg === "--max-cycles" && rest[i + 1]) {
      opts.maxCycles = Number(rest[i + 1]);
      i += 2;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
      i += 1;
    } else {
      i += 1;
    }
  }
  return opts;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    throw new Error(`Node.js >= 22.18.0 required (current: ${process.version}). Run 'nvm use' first.`);
  }
}

async function runCli(argv) {
  checkNodeVersion();
  const { openNightShiftMemory } = await import("./memory.js");
  const { createNightShiftRuntime } = await import("./workflow.js");

  const args = parseArgs(argv);
  const config = loadConfig({
    projectDir: PACKAGE_ROOT,
    hours: args.hours,
    intervalMs: args.intervalMs,
    maxCycles: args.maxCycles,
    dryRun: args.dryRun,
  });

  const logger = createShiftLogger(config.runsDir);
  const memory = await openNightShiftMemory(config.memoryDbPath, config.workspaceId);
  const runtime = await createNightShiftRuntime({ config, memory, logger });

  const shutdown = new AbortController();
  const stopHandler = (sig) => {
    logger.log("shift.signal", `Received ${sig}, stopping cleanly after current step`);
    shutdown.abort();
  };
  process.on("SIGINT", stopHandler);
  process.on("SIGTERM", stopHandler);

  try {
    if (args.command === "status") {
      const interrupted = await runtime.findInterruptedRun();
      const runs = await runtime.runsStore.list();
      const outcomes = await memory.listOutcomes();
      process.stdout.write(
        `${JSON.stringify(
          {
            runsCount: runs.length,
            interruptedThread: interrupted?.metadata?.threadId ?? null,
            outcomesCount: outcomes.length,
            runsDbPath: config.runsDbPath,
          },
          null,
          2
        )}\n`
      );
      return;
    }

    if (args.command === "report") {
      const report = await generateMorningReport({ config, memory, runsStore: runtime.runsStore });
      process.stdout.write(`${report.markdown}\nSaved: ${report.reportPath}\n`);
      return;
    }

    if (args.command === "once") {
      await runtime.runOrResumeCycle();
      await generateMorningReport({ config, memory, runsStore: runtime.runsStore });
      return;
    }

    if (args.command === "shift") {
      const durationMs = config.shift.hours * 3_600_000;
      const deadline = Date.now() + durationMs;
      let cycle = 0;

      logger.log("shift.started", `Night Shift started (${config.shift.hours}h, interval ${config.shift.intervalMs}ms, model=${config.modelSpec})`, {
        targetRepo: config.targetRepo,
        hours: config.shift.hours,
      });

      while (!shutdown.signal.aborted && Date.now() < deadline) {
        cycle += 1;
        await runtime.runOrResumeCycle();
        await generateMorningReport({ config, memory, runsStore: runtime.runsStore });

        if (config.shift.maxCycles !== null && cycle >= config.shift.maxCycles) {
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await sleep(Math.min(config.shift.intervalMs, remaining), shutdown.signal);
      }

      const report = await generateMorningReport({ config, memory, runsStore: runtime.runsStore });
      logger.log("shift.finished", `Night Shift finished after ${cycle} cycle(s). Morning report: ${report.reportPath}`);
      return;
    }

    throw new Error(`Unknown command '${args.command}'. Use: once | shift | status | report`);
  } finally {
    process.off("SIGINT", stopHandler);
    process.off("SIGTERM", stopHandler);
    runtime.close();
    memory.close();
  }
}

runCli(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`[night-shift] fatal: ${error.message}\n`);
  process.exitCode = 1;
});
