import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Create an append-only logger writing human logs and structured JSONL to runs/. */
export function createShiftLogger(runsDir, options = {}) {
  mkdirSync(runsDir, { recursive: true });
  const logPath = path.join(runsDir, "night-shift.log");
  const eventsPath = path.join(runsDir, "events.jsonl");
  const echo = options.stdout !== false;

  function log(type, message, data = {}) {
    const timestamp = new Date().toISOString();
    const record = { timestamp, type, message, ...data };
    appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, "utf8");
    const line = `[${timestamp}] [${type}] ${message}\n`;
    appendFileSync(logPath, line, "utf8");
    if (echo) {
      process.stdout.write(line);
    }
    return record;
  }

  return { logPath, eventsPath, log };
}

/** Read structured events from runs/events.jsonl, skipping torn tail lines from hard crashes. */
export function readShiftEvents(runsDir) {
  const eventsPath = path.join(runsDir, "events.jsonl");
  if (!existsSync(eventsPath)) {
    return [];
  }
  const raw = readFileSync(eventsPath, "utf8");
  const events = [];
  let ignoredCorruptLines = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      ignoredCorruptLines += 1;
    }
  }
  if (ignoredCorruptLines > 0) {
    process.stderr.write(`[logger] skipped ${ignoredCorruptLines} partial event line(s)\n`);
  }
  return events;
}
