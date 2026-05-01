#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(CURRENT_DIR, "..");
const WATCH_TARGETS = [
  { targetPath: path.join(PROJECT_ROOT, "space"), kind: "file" },
  { targetPath: path.join(PROJECT_ROOT, "space.js"), kind: "file" },
  { targetPath: path.join(PROJECT_ROOT, "commands"), kind: "commands" },
  { targetPath: path.join(PROJECT_ROOT, "server"), kind: "server" }
];
const SERVER_CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const SCAN_INTERVAL_MS = 750;
const RESTART_DEBOUNCE_MS = 1_000;
const SHUTDOWN_GRACE_MS = 2_000;

let childProcess = null;
let currentSnapshot = "";
let scanTimer = null;
let restartDebounceTimer = null;
let scanInProgress = false;
let isShuttingDown = false;
let isRestartInProgress = false;
let hardKillTimer = null;
let pendingRestartReasons = new Set();

function toRelativePath(targetPath) {
  return path.relative(PROJECT_ROOT, targetPath) || ".";
}

function isIgnoredDirectory(relativePath) {
  if (!relativePath) {
    return false;
  }

  const baseName = path.basename(relativePath);
  if (baseName.startsWith(".")) {
    return true;
  }

  return relativePath === "server/data" || relativePath.startsWith("server/data/")
    || relativePath === "server/tmp" || relativePath.startsWith("server/tmp/");
}

function shouldIncludeFile(relativePath, kind) {
  const baseName = path.basename(relativePath);
  if (baseName.startsWith(".")) {
    return false;
  }

  if (kind === "file") {
    return true;
  }

  if (kind === "commands") {
    return true;
  }

  if (kind === "server") {
    return SERVER_CODE_EXTENSIONS.has(path.extname(relativePath));
  }

  return false;
}

async function readStats(targetPath) {
  try {
    return await fs.stat(targetPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

async function collectSnapshotEntries(targetPath, entries, kind) {
  const stats = await readStats(targetPath);
  if (!stats) {
    return;
  }

  const relativePath = toRelativePath(targetPath);

  if (stats.isDirectory()) {
    if (isIgnoredDirectory(relativePath)) {
      return;
    }

    const children = await fs.readdir(targetPath, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name));

    for (const child of children) {
      await collectSnapshotEntries(path.join(targetPath, child.name), entries, kind);
    }

    return;
  }

  if (!stats.isFile() || !shouldIncludeFile(relativePath, kind)) {
    return;
  }

  entries.push(`${relativePath}:${stats.size}:${Math.trunc(stats.mtimeMs)}`);
}

async function buildSnapshot() {
  const entries = [];

  for (const watchTarget of WATCH_TARGETS) {
    await collectSnapshotEntries(watchTarget.targetPath, entries, watchTarget.kind);
  }

  return entries.join("\n");
}

function describeSnapshotChange(previousSnapshot, nextSnapshot) {
  const previousEntries = new Set(previousSnapshot ? previousSnapshot.split("\n") : []);
  const nextEntries = new Set(nextSnapshot ? nextSnapshot.split("\n") : []);

  for (const entry of nextEntries) {
    if (!previousEntries.has(entry)) {
      return entry.split(":")[0];
    }
  }

  for (const entry of previousEntries) {
    if (!nextEntries.has(entry)) {
      return entry.split(":")[0];
    }
  }

  return "watched backend sources";
}

function clearHardKillTimer() {
  if (hardKillTimer) {
    clearTimeout(hardKillTimer);
    hardKillTimer = null;
  }
}

function clearRestartDebounceTimer() {
  if (restartDebounceTimer) {
    clearTimeout(restartDebounceTimer);
    restartDebounceTimer = null;
  }
}

function formatPendingRestartReason() {
  const reasons = [...pendingRestartReasons].sort((left, right) => left.localeCompare(right));

  if (reasons.length === 0) {
    return "watched backend sources";
  }

  if (reasons.length === 1) {
    return reasons[0];
  }

  if (reasons.length === 2) {
    return `${reasons[0]} and ${reasons[1]}`;
  }

  return `${reasons[0]} and ${reasons.length - 1} other files`;
}

function scheduleHardKill(child) {
  clearHardKillTimer();

  hardKillTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, SHUTDOWN_GRACE_MS);
}

function startServerProcess() {
  const args = [path.join(PROJECT_ROOT, "space"), "serve", ...process.argv.slice(2)];

  childProcess = spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
    stdio: "inherit"
  });

  childProcess.once("exit", (code, signal) => {
    childProcess = null;
    clearHardKillTimer();

    if (isShuttingDown) {
      process.exit(code ?? 0);
      return;
    }

    if (isRestartInProgress) {
      isRestartInProgress = false;
      startServerProcess();
      return;
    }

    const exitLabel = signal ? `signal ${signal}` : `code ${code}`;
    console.error(`[docker] Serve process exited with ${exitLabel}. Watching for changes...`);
  });
}

function requestRestart(reason) {
  if (isShuttingDown) {
    return;
  }

  if (isRestartInProgress) {
    scheduleRestart(reason);
    return;
  }

  console.log(`[docker] Change detected in ${reason}. Restarting server...`);

  if (!childProcess) {
    startServerProcess();
    return;
  }

  isRestartInProgress = true;
  childProcess.kill("SIGTERM");
  scheduleHardKill(childProcess);
}

function flushScheduledRestart() {
  clearRestartDebounceTimer();

  if (pendingRestartReasons.size === 0 || isShuttingDown) {
    return;
  }

  const reason = formatPendingRestartReason();
  pendingRestartReasons = new Set();
  requestRestart(reason);
}

function scheduleRestart(reason) {
  if (isShuttingDown) {
    return;
  }

  pendingRestartReasons.add(reason);
  clearRestartDebounceTimer();

  restartDebounceTimer = setTimeout(() => {
    flushScheduledRestart();
  }, RESTART_DEBOUNCE_MS);
}

async function scanForChanges() {
  if (scanInProgress || isShuttingDown) {
    return;
  }

  scanInProgress = true;

  try {
    const nextSnapshot = await buildSnapshot();

    if (!currentSnapshot) {
      currentSnapshot = nextSnapshot;
      return;
    }

    if (nextSnapshot !== currentSnapshot) {
      const changedPath = describeSnapshotChange(currentSnapshot, nextSnapshot);
      currentSnapshot = nextSnapshot;
      scheduleRestart(changedPath);
    }
  } catch (error) {
    console.error("[docker] Failed to scan watch targets.");
    console.error(error);
  } finally {
    scanInProgress = false;
  }
}

function startWatching() {
  scanTimer = setInterval(() => {
    void scanForChanges();
  }, SCAN_INTERVAL_MS);
}

function stopWatching() {
  if (scanTimer) {
    clearInterval(scanTimer);
    scanTimer = null;
  }
}

function shutdown() {
  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;
  stopWatching();
  clearRestartDebounceTimer();

  if (!childProcess) {
    process.exit(0);
    return;
  }

  childProcess.kill("SIGTERM");
  scheduleHardKill(childProcess);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await scanForChanges();
startServerProcess();
startWatching();
