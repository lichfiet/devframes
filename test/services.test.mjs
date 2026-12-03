import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ServiceManager, normalizeServices, probeOpenapi } from "../src/services.mjs";

function fake(defs, { up = new Set(), failing = new Set(), probeDocs = async () => null } = {}) {
  const launched = [];
  const stopped = [];
  const exits = new Map();
  const m = new ServiceManager({
    services: normalizeServices(defs),
    isUp: async (s) => up.has(s.id),
    findExternal: () => null,
    probeDocs,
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

function serve(handler) {
  return new Promise((resolve) => {
    const srv = createServer(handler).listen(0, "127.0.0.1", () => resolve(srv));
  });
}

test("probeOpenapi reads a spec, and is null for non-specs and errors", async () => {
  const srv = await serve((req, res) => {
    if (req.url === "/openapi.json") return res.end(JSON.stringify({ openapi: "3.1.0", info: { title: "API", version: "1" }, paths: { "/a": {}, "/b": {} } }));
    if (req.url === "/notspec.json") return res.end(JSON.stringify({ hello: 1 }));
    res.writeHead(404).end();
  });
  const port = srv.address().port;
  const [svc] = normalizeServices([{ id: "api", port }]);
  assert.deepEqual(await probeOpenapi(svc), { path: "/openapi.json", title: "API", version: "1", paths: 2 });
  assert.equal(await probeOpenapi({ ...svc, openapi: "/notspec.json" }), null);
  assert.equal(await probeOpenapi({ ...svc, openapi: "/missing" }), null);
  assert.equal(await probeOpenapi({ ...svc, openapi: false }), null);
  assert.equal(await probeOpenapi({ ...svc, readyCheck: "tcp" }), null, "tcp services aren't probed");
  srv.close();
});

test("docs are probed only while running and cached", async () => {
  let probes = 0;
  const { m } = fake([{ id: "api", port: 8000 }], { probeDocs: async () => (probes++, { path: "/openapi.json", paths: 3 }) });
  assert.equal(await m.docs(m.def("api"), false), null);
  assert.equal(probes, 0);
  assert.equal((await m.docs(m.def("api"), true)).paths, 3);
  await m.docs(m.def("api"), true);
  assert.equal(probes, 1, "second call hits the cache");
  await m.docs(m.def("api"), false);
  await m.docs(m.def("api"), true);
  assert.equal(probes, 2, "stopping clears the cache");
});
