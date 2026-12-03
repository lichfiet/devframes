/**
 * Devframes: glues config + worktree discovery + SessionManager + an HTTP API
 * and serves the UI.
 *
 *   const df = await createDevframes({ root });
 *   await df.listen();        // http://localhost:<uiPort>
 *   await df.close();         // stops every managed dev server
 */
import { createServer, request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join, extname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadConfig, fillTemplate, activeProfile, profileEnv, resolveViewports } from "./config.mjs";
import { listWorktrees, worktreeDetail, worktreeChanges, fetchBase } from "./worktrees.mjs";
import { SessionManager } from "./manager.mjs";
import { allocatePort, httpUp, tcpUp } from "./ports.mjs";
import { launchServer, groupRss, tailLines } from "./process.mjs";
import { ServiceManager, normalizeServices } from "./services.mjs";
import { Broker } from "./broker.mjs";
import { prepareWorktree, runFix } from "./setup.mjs";
import { readState, updateState, clearState } from "./state.mjs";
import { combineCandidates, buildCombined, combinedPath } from "./combine.mjs";

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "ui");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

export async function createDevframes({ root, config, uiPort, log = console.log } = {}) {
  const cfg = config ?? (await loadConfig(root));
  if (uiPort) cfg.uiPort = uiPort;
  const logDir = join(tmpdir(), "devframes", cfg.root.replace(/[^\w]+/g, "_"));
  const badges = new Map(); // id -> [{label, fix, path}]
  const fixing = new Map(); // id -> label
  let worktrees = [];

  const serviceDefs = normalizeServices(cfg.services);
  const serviceLog = (id) => join(logDir, `service-${id}.log`);
  const services = new ServiceManager({
    services: serviceDefs,
    launch: (svc) => {
      const vars = { port: svc.port ?? "", root: cfg.root, mainRoot: cfg.root, name: svc.id };
      const cwd = svc.cwd ? resolve(cfg.root, fillTemplate(svc.cwd, vars)) : cfg.root;
      const env = Object.fromEntries(Object.entries(svc.env).map(([k, v]) => [k, fillTemplate(String(v), vars)]));
      const command = fillTemplate(svc.command ?? "", vars);
      if (!command) throw new Error(`service ${svc.id} has no command`);
      log(`▶ service ${svc.id}${svc.port ? ` :${svc.port}` : ""}  ${command}`);
      return launchServer({
        command,
        cwd,
        env,
        port: svc.port,
        logFile: serviceLog(svc.id),
        readyPath: svc.readyPath,
        readyCheck: svc.readyCheck,
        readyLog: svc.readyLog,
        readyTimeoutMs: svc.readyTimeoutMs,
      });
    },
  });
  services.on("change", (id, why) => why && why !== "starting" && log(`· service ${id}: ${why}`));
  const broker = cfg.broker?.type === "redis" || (cfg.broker && !cfg.broker.type) ? new Broker({ url: cfg.broker.url }) : null;
  const streams = new Set(); // open broker live feeds, closed on exit

  async function refreshWorktrees() {
    worktrees = await listWorktrees(cfg.root);
    return worktrees;
  }
  const byId = (id) => worktrees.find((w) => w.id === id);

  const manager = new SessionManager({
    maxRunning: cfg.maxRunning,
    idleTimeoutMs: cfg.idleTimeoutMs,
    launch: async (id) => {
      const wt = byId(id) ?? (await refreshWorktrees(), byId(id));
      if (!wt) throw new Error(`unknown session ${id}`);
      // The profile's backing services come up first (adopted if already running).
      for (const need of cfg.profiles?.[profileOf(id)]?.needs ?? []) {
        await services.start(need).catch((err) => {
          throw new Error(`profile needs ${need}: ${err.message}`);
        });
      }
      // The main checkout may already be served by something else (a dev
      // server the user started). Adopt it rather than fighting for the port.
      if (wt.isMain && cfg.mainPort && (await (cfg.readyCheck === "tcp" ? tcpUp(cfg.mainPort) : httpUp(cfg.mainPort, cfg.readyPath)))) {
        return { port: cfg.mainPort, pid: null, external: true, stop() {}, onExit() {} };
      }
      if (!wt.isMain) badges.set(id, await prepareWorktree(cfg, wt.path));
      const taken = new Set([cfg.uiPort, cfg.mainPort, ...manager.running().map((s) => s.port)].filter(Boolean));
      const port = wt.isMain && cfg.mainPort ? cfg.mainPort : await allocatePort(cfg.ports, taken);
      const vars = {
        port,
        root: wt.path,
        mainRoot: cfg.root,
        name: wt.name,
        cacheDir: join(tmpdir(), "devframes-cache", wt.name),
      };
      const template = wt.isMain ? cfg.mainCommand : cfg.command;
      if (!template) throw new Error("no dev command: nothing detected in package.json, set `command` in devframes.config.mjs");
      const command = fillTemplate(template, vars);
      const env = Object.fromEntries(Object.entries(profileEnv(cfg, profileOf(id))).map(([k, v]) => [k, fillTemplate(String(v), vars)]));
      log(`▶ ${wt.name} :${port}  ${command}`);
      return launchServer({
        command,
        cwd: wt.path,
        env,
        port,
        logFile: join(logDir, `${wt.name}.log`),
        readyPath: cfg.readyPath,
        readyCheck: cfg.readyCheck,
        readyTimeoutMs: cfg.readyTimeoutMs,
      });
    },
  });
  manager.on("change", (id, why) => why && why !== "started" && log(`· ${id}: ${why}`));

  const reaper = setInterval(
    () => manager.reap(),
    Math.max(1_000, Math.min(30_000, cfg.idleTimeoutMs / 4)),
  );
  reaper.unref();

  const profileOf = (id) => activeProfile(cfg, readState(cfg.root)?.profiles?.[id]);

  async function setProfile(id, name) {
    if (!(name in (cfg.profiles ?? {}))) throw new Error(`unknown profile ${name}`);
    updateState(cfg.root, { profiles: { ...readState(cfg.root)?.profiles, [id]: name } });
    // Env is fixed at spawn, so a running server restarts to pick it up.
    if (manager.get(id)?.status === "running" && !manager.get(id).handle?.external) {
      manager.stop(id, `profile: ${name}`);
      manager.start(id).catch(() => {});
    }
  }

  async function sessions() {
    await refreshWorktrees();
    return Promise.all(
      worktrees.map(async (w) => {
        const s = manager.get(w.id);
        return {
          id: w.id,
          name: w.name,
          path: w.path,
          branch: w.branch,
          head: w.head,
          isMain: w.isMain,
          ...(await worktreeDetail(w.path)),
          status: fixing.has(w.id) ? "fixing" : (s?.status ?? "stopped"),
          port: s?.port ?? null,
          url: s?.port ? `http://localhost:${s.port}` : null,
          external: Boolean(s?.handle?.external),
          pinned: manager.isPinned(w.id),
          profile: profileOf(w.id),
          lastSeen: s?.lastSeen ?? null,
          rss: s?.pid ? groupRss(s.pid) : null,
          error: s?.error ?? null,
          badges: badges.get(w.id) ?? [],
          fixing: fixing.get(w.id) ?? null,
        };
      }),
    );
  }

  async function fix(id, label) {
    const wt = byId(id);
    const badge = (badges.get(id) ?? []).find((b) => b.label === label);
    if (!wt || !badge) throw new Error("unknown badge");
    const wasRunning = manager.get(id)?.status === "running";
    manager.stop(id, `fixing: ${label}`);
    fixing.set(id, label);
    try {
      const code = await runFix(cfg, wt.path, badge, () => {});
      if (code !== 0) throw new Error(`${badge.fix} exited ${code}`);
      badges.set(id, (badges.get(id) ?? []).filter((b) => b !== badge));
    } finally {
      fixing.delete(id);
    }
    if (wasRunning) manager.start(id).catch(() => {});
  }

  let combineBuilding = false;
  let combineResult = null;
  async function combine(branches) {
    if (combineBuilding) throw new Error("a combine build is already running");
    combineBuilding = true;
    try {
      updateState(cfg.root, { combine: { selected: branches } });
      const id = (await refreshWorktrees()).find((w) => w.path === combinedPath(cfg.root, cfg.combine))?.id;
      if (id) manager.stop(id, "rebuilding combined");
      combineResult = await buildCombined(cfg.root, branches, { baseRef: cfg.baseRef, combine: cfg.combine, log });
      const wt = (await refreshWorktrees()).find((w) => w.path === combinedPath(cfg.root, cfg.combine));
      manager.clearError(wt.id);
      await manager.start(wt.id).catch((err) => (combineResult.startError = err.message));
      return combineResult;
    } catch (err) {
      combineResult = { error: err.message, at: Date.now() };
      throw err;
    } finally {
      combineBuilding = false;
    }
  }

  let lastFetch = 0;
  const routes = {
    "GET /api/config": () => ({
      root: cfg.root,
      viewports: resolveViewports(cfg),
      routes: cfg.routes,
      startPath: cfg.startPath,
      links: cfg.links,
      maxRunning: cfg.maxRunning,
      idleTimeoutMs: cfg.idleTimeoutMs,
      profiles: Object.keys(cfg.profiles ?? {}),
      profileNeeds: Object.fromEntries(Object.entries(cfg.profiles ?? {}).map(([k, p]) => [k, p.needs ?? []])),
      services: serviceDefs.map((s) => ({ id: s.id, name: s.name })),
      broker: broker ? { type: "redis", url: broker.url } : null,
    }),
    "GET /api/services": async () => ({ services: await services.list() }),
    "POST /api/service/start": async (q) => (await services.start(q.get("id")), { ok: true }),
    "POST /api/service/stop": (q) => ({ ok: services.stop(q.get("id")) }),
    "POST /api/service/restart": async (q) => (await services.restart(q.get("id")), { ok: true }),
    "POST /api/services/startAll": async () => ({ errors: await services.startAll() }),
    "POST /api/services/stopAll": () => (services.stopAll(), { ok: true }),
    "GET /api/service/log": (q) => {
      services.def(q.get("id"));
      return { lines: tailLines(serviceLog(q.get("id")), Math.min(2000, Number(q.get("lines") ?? 300))) };
    },
    "GET /api/broker": async () => {
      if (!broker) throw new Error("no broker configured");
      return broker.snapshot();
    },
    "GET /api/broker/peek": async (q) => {
      if (!broker) throw new Error("no broker configured");
      return broker.peek(q.get("key"), Math.min(200, Number(q.get("n") ?? 20)));
    },
    "GET /api/sessions": async () => ({ sessions: await sessions(), maxRunning: manager.maxRunning }),
    "GET /api/changes": async (q) => {
      const wt = byId(q.get("id"));
      if (!wt) throw new Error(`unknown session ${q.get("id")}`);
      // Fetch the base at most once a minute, so "behind" means something.
      if (Date.now() - lastFetch > 60_000) {
        lastFetch = Date.now();
        await fetchBase(cfg.root, cfg.baseRef).catch(() => {});
      }
      return worktreeChanges(wt.path, cfg.baseRef);
    },
    "GET /api/combine": async () => ({
      branches: await combineCandidates(cfg.root, cfg.baseRef, cfg.combine),
      selected: readState(cfg.root)?.combine?.selected ?? [],
      building: combineBuilding,
      result: combineResult,
    }),
    "POST /api/combine": async (q) => combine((q.get("branches") ?? "").split(",").filter(Boolean)),
    "POST /api/rebuild": async () => combine(readState(cfg.root)?.combine?.selected ?? []),
    "POST /api/start": async (q) => {
      manager.clearError(q.get("id"));
      const s = await manager.start(q.get("id"));
      return { id: s.id, port: s.port };
    },
    "POST /api/stop": (q) => ({ ok: manager.stop(q.get("id")) }),
    "POST /api/profile": async (q) => (await setProfile(q.get("id"), q.get("name")), { ok: true }),
    "POST /api/pin": (q) => (manager.pin(q.get("id"), q.get("on") !== "0"), { ok: true }),
    "POST /api/ping": (q) => ({ ok: manager.ping(q.get("id")) }),
    "POST /api/stopAll": () => (manager.stopAll(), { ok: true }),
    "POST /api/fix": async (q) => (await fix(q.get("id"), q.get("badge")), { ok: true }),
  };

  /** Server-sent events: the broker's live feed (?mode=pubsub|monitor). */
  async function brokerStream(req, res, q) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    let stop = () => {};
    const done = () => {
      streams.delete(done);
      stop();
      res.end();
    };
    streams.add(done);
    req.on("close", done);
    try {
      stop = await broker.stream(q.get("mode") === "monitor" ? "monitor" : "pubsub", send);
      if (!streams.has(done)) stop(); // client left while we were connecting
      else send({ kind: "open" });
    } catch (err) {
      send({ kind: "error", error: err.message });
      done();
    }
  }

  /**
   * /svc/<id>/<path> → http://localhost:<port>/<path>. Same-origin access to a
   * service for the API-docs tab: the spec, and "Try it out" requests. Drops
   * frame-blocking headers (core sends X-Frame-Options: DENY). Only reaches
   * configured service ports, and devframes listens on 127.0.0.1 only.
   */
  function proxyService(req, res, url) {
    const m = url.pathname.match(/^\/svc\/([^/]+)(\/.*)?$/);
    const d = m && serviceDefs.find((x) => x.id === decodeURIComponent(m[1]));
    if (!d?.port) return res.writeHead(404, { "content-type": "text/plain" }).end("unknown service");
    const headers = { ...req.headers, host: `localhost:${d.port}` };
    delete headers.origin;
    delete headers.referer;
    const up = httpRequest(
      { host: "localhost", port: d.port, method: req.method, path: (m[2] ?? "/") + url.search, headers },
      (r) => {
        const h = { ...r.headers };
        delete h["x-frame-options"];
        delete h["content-security-policy"];
        res.writeHead(r.statusCode, h);
        r.pipe(res);
      },
    );
    up.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`${d.name} isn't answering on :${d.port} (${err.code ?? err.message})`);
    });
    req.pipe(up);
  }

  const http = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/svc/")) return proxyService(req, res, url);
    if (req.method === "GET" && url.pathname === "/api/broker/stream" && broker) return brokerStream(req, res, url.searchParams);
    const handler = routes[`${req.method} ${url.pathname}`];
    if (handler) {
      try {
        const body = await handler(url.searchParams);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(body));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(err?.message ?? err) }));
      }
      return;
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (file.includes("..")) return res.writeHead(400).end();
    try {
      const body = readFileSync(join(UI_DIR, file));
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(reaper);
    manager.stopAll("devframes exit");
    services.stopAll("devframes exit");
    for (const done of [...streams]) done();
    broker?.close();
    clearState(cfg.root);
    await new Promise((r) => http.close(() => r()));
  }

  return {
    config: cfg,
    manager,
    services,
    sessions,
    close,
    listen: () =>
      new Promise((resolve, reject) => {
        http.once("error", reject);
        http.listen(cfg.uiPort, "127.0.0.1", async () => {
          updateState(cfg.root, { pid: process.pid, uiPort: cfg.uiPort, startedAt: Date.now() });
          await refreshWorktrees();
          resolve(`http://localhost:${cfg.uiPort}`);
        });
      }),
  };
}
