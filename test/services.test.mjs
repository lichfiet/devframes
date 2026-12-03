import { test } from "node:test";
import assert from "node:assert/strict";
import { ServiceManager, normalizeServices } from "../src/services.mjs";

function fake(defs, { up = new Set(), failing = new Set() } = {}) {
  const launched = [];
  const stopped = [];
  const exits = new Map();
  const m = new ServiceManager({
    services: normalizeServices(defs),
    isUp: async (s) => up.has(s.id),
    findExternal: () => null,
    launch: async (s) => {
      if (failing.has(s.id)) throw new Error("boom");
      launched.push(s.id);
      return { pid: 100 + launched.length, stop: () => stopped.push(s.id), onExit: (fn) => exits.set(s.id, fn), log: `/tmp/${s.id}.log` };
    },
  });
  return { m, launched, stopped, exits };
}

test("normalizeServices fills readiness defaults and rejects bad graphs", () => {
  const [web, worker, quiet] = normalizeServices([
    { id: "web", port: 8000 },
    { id: "worker", readyLog: "ready" },
    { id: "quiet" },
  ]);
  assert.equal(web.readyCheck, "http");
  assert.equal(worker.readyCheck, "log");
  assert.equal(quiet.readyCheck, "none");
  assert.throws(() => normalizeServices([{ id: "a", dependsOn: ["x"] }]), /unknown x/);
  assert.throws(() => normalizeServices([{ id: "a" }, { id: "a" }]), /duplicate/);
  assert.throws(
    () => normalizeServices([{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }]),
    /cycle/,
  );
});

test("start brings dependencies up first, once", async () => {
  const { m, launched } = fake([
    { id: "redis", port: 6379, readyCheck: "tcp" },
    { id: "api", port: 8000, dependsOn: ["redis"] },
    { id: "worker", dependsOn: ["redis", "api"] },
  ]);
  await m.start("worker");
  assert.deepEqual(launched, ["redis", "api", "worker"]);
  await m.start("api");
  assert.deepEqual(launched, ["redis", "api", "worker"]);
});

test("an already-running service is adopted, not launched or stopped", async () => {
  const { m, launched, stopped } = fake([{ id: "redis", port: 6379 }, { id: "api", port: 8000, dependsOn: ["redis"] }], {
    up: new Set(["redis"]),
  });
  await m.start("api");
  assert.deepEqual(launched, ["api"]);
  assert.equal(m.stop("redis"), false);
  m.stopAll();
  assert.deepEqual(stopped, ["api"]);
});

test("a failing dependency fails the dependent with a clear error", async () => {
  const { m, launched } = fake([{ id: "redis" }, { id: "api", dependsOn: ["redis"] }], { failing: new Set(["redis"]) });
  await assert.rejects(m.start("api"), /api needs redis: boom/);
  assert.deepEqual(launched, []);
});

test("a crash leaves an error state that a restart clears", async () => {
  const { m, exits, launched } = fake([{ id: "api" }]);
  await m.start("api");
  exits.get("api")();
  assert.equal(m.state.get("api").status, "error");
  await m.restart("api");
  assert.equal(m.state.get("api").status, "running");
  assert.equal(launched.length, 2);
});

test("startAll collects failures instead of stopping at the first", async () => {
  const { m, launched } = fake([{ id: "a" }, { id: "b" }, { id: "c" }], { failing: new Set(["b"]) });
  const errors = await m.startAll();
  assert.deepEqual(Object.keys(errors), ["b"]);
  assert.deepEqual(launched, ["a", "c"]);
});
