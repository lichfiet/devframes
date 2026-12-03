import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchServer, tailLines } from "../src/process.mjs";

const dir = mkdtempSync(join(tmpdir(), "devframes-proc-"));

test("readyCheck log waits for a matching line written after start", async () => {
  const logFile = join(dir, "worker.log");
  const h = await launchServer({
    command: `echo "Connected to redis (old run)" >> ${logFile}; sleep 0.3; echo booting; sleep 0.3; echo "Connected to redis"; sleep 30`,
    cwd: dir,
    env: {},
    logFile,
    readyCheck: "log",
    readyLog: "^Connected to redis$",
    readyTimeoutMs: 5_000,
  });
  try {
    assert.ok(tailLines(logFile).includes("Connected to redis"));
  } finally {
    h.stop();
  }
});

test("a process that exits during startup rejects", async () => {
  await assert.rejects(
    launchServer({ command: "exit 3", cwd: dir, env: {}, logFile: join(dir, "dead.log"), readyCheck: "none", readyTimeoutMs: 5_000 }),
    /exited during startup/,
  );
});
