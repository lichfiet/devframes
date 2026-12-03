/**
 * Spawning dev servers: each runs in its own process group (so `npx` → `vite`
 * trees die together), logs to a file, and counts as up once its readiness
 * path answers.
 */
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readdirSync, readFileSync, readSync, closeSync, fstatSync } from "node:fs";
import { join } from "node:path";
import { httpUp, tcpUp } from "./ports.mjs";

/**
 * readyCheck: "http" (readyPath answers below 500), "tcp" (port accepts),
 * "log" (the log gains a line matching `readyLog`, a regex string), or
 * "none" (still alive after a second).
 * @returns {Promise<{ port, pid, stop, onExit, log }>}
 */
export async function launchServer({ command, cwd, env, port, logFile, readyPath = "/", readyCheck = "http", readyLog = null, readyTimeoutMs = 120_000 }) {
  mkdirSync(join(logFile, ".."), { recursive: true });
  const out = openSync(logFile, "a");
  const logStart = fstatSync(out).size;
  const startedAt = Date.now();
  const logRe = readyLog ? new RegExp(readyLog, "m") : null; // ^ and $ match per line
  const isReady = async () => {
    if (readyCheck === "tcp") return tcpUp(port);
    if (readyCheck === "log") return logRe ? logRe.test(readFrom(logFile, logStart)) : false;
    if (readyCheck === "none") return Date.now() - startedAt > 1_000;
    return httpUp(port, readyPath);
  };
  const target = readyCheck === "log" ? `log /${readyLog}/` : readyCheck === "none" ? "process" : `:${port}${readyCheck === "tcp" ? "" : readyPath}`;
  const child = spawn(command, {
    cwd,
    shell: true,
    detached: true, // own process group
    env: { ...process.env, ...env },
    stdio: ["ignore", out, out],
  });
  const exitHandlers = [];
  let exited = false;
  child.on("exit", () => {
    exited = true;
    for (const fn of exitHandlers) fn();
  });
  const stop = () => killGroup(child.pid);

  const until = Date.now() + readyTimeoutMs;
  while (true) {
    if (exited) throw new Error(`exited during startup (see ${logFile})`);
    if (await isReady()) break;
    if (Date.now() > until) {
      stop();
      throw new Error(`timed out after ${Math.round(readyTimeoutMs / 1000)}s waiting for ${target}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { port, pid: child.pid, stop, onExit: (fn) => exitHandlers.push(fn), log: logFile };
}

/** The log's text written since byte `from` (capped at the last 256 KB). */
export function readFrom(file, from = 0, cap = 256 * 1024) {
  let fd;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(from, size - cap);
    if (size <= start) return "";
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd != null) closeSync(fd);
  }
}

/** Last `n` lines of a log file. */
export function tailLines(file, n = 200) {
  const lines = readFrom(file).split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-n);
}

export function killGroup(pid, signal = "SIGTERM") {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* gone */
    }
  }
}

/**
 * Resident memory (bytes) of a process group, summed from /proc. Linux only;
 * returns null elsewhere.
 */
export function groupRss(pgid) {
  if (!pgid || process.platform !== "linux") return null;
  let total = 0;
  try {
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      let stat;
      try {
        stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      } catch {
        continue;
      }
      // pgrp is the 5th field, after "(comm)" which may contain spaces.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[2]) !== pgid) continue;
      const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
      if (m) total += Number(m[1]) * 1024;
    }
  } catch {
    return null;
  }
  return total;
}
