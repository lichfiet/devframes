/**
 * Backing services: the API, worker and broker your previews talk to. Unlike
 * sessions (one per worktree, idle-reaped), a service is a single long-lived
 * process devframes can start, stop and watch, in dependency order.
 *
 * Config entry:
 *   { id: "core", name: "API", cwd: "../api", command: "uvicorn app:app --port {port}",
 *     port: 8000, readyCheck: "http", readyPath: "/health", env: {}, dependsOn: ["redis"],
 *     match: "app.run_local",   // no port? find a running copy by command line
 *     readyLog: "Connected to", // readyCheck "log": regex the log must match
 *     url: "http://localhost:8000/docs",
 *     openapi: "/openapi.json" }   // where its OpenAPI spec lives (the default); false: none
 *
 * An http service whose spec answers gets an "API docs" tab in the UI, served
 * through devframes' /svc/<id>/ proxy so frame-blocking headers don't apply.
 *
 * A service that's already up when devframes looks (someone else started it)
 * is adopted: shown as running and "external", never stopped by devframes.
 */
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { httpUp, tcpUp } from "./ports.mjs";

/** Fill in defaults and check ids / dependencies. Throws on a bad config. */
export function normalizeServices(list = []) {
  const ids = new Set();
  const out = list.map((s) => {
    if (!s?.id) throw new Error("services: every entry needs an id");
    if (ids.has(s.id)) throw new Error(`services: duplicate id ${s.id}`);
    ids.add(s.id);
    const readyCheck = s.readyCheck ?? (s.port ? "http" : s.readyLog ? "log" : "none");
    return {
      name: s.id,
      cwd: null,
      env: {},
      dependsOn: [],
      readyPath: "/",
      openapi: "/openapi.json",
      readyTimeoutMs: 60_000,
      ...s,
      readyCheck,
    };
  });
  for (const s of out) {
    for (const d of s.dependsOn) if (!ids.has(d)) throw new Error(`services: ${s.id} depends on unknown ${d}`);
  }
  // Reject cycles up front, so start() can't recurse forever.
  const visit = (id, path) => {
    if (path.includes(id)) throw new Error(`services: dependency cycle ${[...path, id].join(" → ")}`);
    for (const d of out.find((s) => s.id === id).dependsOn) visit(d, [...path, id]);
  };
  for (const s of out) visit(s.id, []);
  return out;
}

/** Is the service answering, by its own readiness rule? (No port: unknown → false.) */
export async function serviceUp(svc) {
  if (!svc.port) return false;
  return svc.readyCheck === "http" ? httpUp(svc.port, svc.readyPath) : tcpUp(svc.port);
}

/**
 * The service's OpenAPI spec summary, or null when it doesn't serve one.
 * `{ path, title, version, paths }`
 */
export async function probeOpenapi(svc, timeoutMs = 5_000) {
  if (!svc.port || !svc.openapi || svc.readyCheck !== "http") return null;
  try {
    const res = await fetch(`http://localhost:${svc.port}${svc.openapi}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const spec = await res.json();
    if (!spec?.openapi && !spec?.swagger) return null;
    return {
      path: svc.openapi,
      title: spec.info?.title ?? null,
      version: spec.info?.version ?? null,
      paths: Object.keys(spec.paths ?? {}).length,
    };
  } catch {
    return null;
  }
}

/**
 * Listening TCP ports → { pid, comm } from `ss -ltnpH` (Linux). Empty map when
 * `ss` is missing or the process belongs to another user.
 */
export function listeners() {
  return new Promise((resolve) => {
    execFile("ss", ["-ltnpH"], { timeout: 2_000 }, (err, stdout) => {
      const map = new Map();
      if (!err) {
        for (const line of stdout.split("\n")) {
          const port = /:(\d+)$/.exec(line.trim().split(/\s+/)[3] ?? "")?.[1];
          const owner = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
          if (port && !map.has(Number(port))) map.set(Number(port), owner ? { comm: owner[1], pid: Number(owner[2]) } : {});
        }
      }
      resolve(map);
    });
  });
}

/** First process whose command line contains `needle` (Linux /proc), skipping ourselves. */
export function findProcess(needle) {
  if (process.platform !== "linux") return null;
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
      // Skip shells wrapping the real process (`sh -c "... needle ..."`): we want the process itself.
      if (cmd.includes(needle) && !/^(\/\S*\/)?(ba|z|da)?sh -c /.test(cmd)) {
        return { pid: Number(pid), comm: readFileSync(`/proc/${pid}/comm`, "utf8").trim() };
      }
    } catch {
      /* gone or not ours */
    }
  }
  return null;
}

/**
 * Docker container publishing `port`, or null. Ports Docker publishes are held
 * by a root-owned docker-proxy, so `ss` can't name them. Cached briefly.
 */
const dockerCache = { at: 0, map: null };
export function dockerPorts(ttlMs = 10_000) {
  if (dockerCache.map && Date.now() - dockerCache.at < ttlMs) return Promise.resolve(dockerCache.map);
  return new Promise((resolve) => {
    execFile("docker", ["ps", "--format", "{{.Names}}\t{{.Ports}}"], { timeout: 3_000 }, (err, stdout) => {
      const map = new Map();
      if (!err) {
        for (const line of stdout.trim().split("\n")) {
          const [name, ports = ""] = line.split("\t");
          for (const m of ports.matchAll(/:(\d+)->/g)) map.set(Number(m[1]), name);
        }
      }
      dockerCache.at = Date.now();
      dockerCache.map = map;
      resolve(map);
    });
  });
}

/** Short process name of a pid (Linux). */
function comm(pid) {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return null;
  }
}

/** Working directory of a pid, home shortened to ~ (Linux). */
export function processCwd(pid) {
  try {
    const cwd = readlinkSync(`/proc/${pid}/cwd`);
    const home = homedir();
    return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
  } catch {
    return null;
  }
}

export class ServiceManager extends EventEmitter {
  /**
   * @param {object} o
   * @param {object[]} o.services  normalized (see normalizeServices)
   * @param {(svc) => Promise<{ pid, stop, onExit, log }>} o.launch
   * @param {(svc) => Promise<boolean>} [o.isUp]   adoption probe
   * @param {(svc) => object|null} [o.findExternal] for port-less services
   */
  constructor({ services, launch, isUp = serviceUp, findExternal = (s) => (s.match ? findProcess(s.match) : null), now = Date.now, probeDocs = probeOpenapi }) {
    super();
    this.defs = new Map(services.map((s) => [s.id, s]));
    this.launch = launch;
    this.isUp = isUp;
    this.findExternal = findExternal;
    this.now = now;
    this.probeDocs = probeDocs;
    /** id -> { at, docs } so the 2.5s status poll doesn't refetch the spec every time */
    this.docsCache = new Map();
    /** id -> { status: "starting"|"running"|"error", handle, error, startedAt, starting } (managed only) */
    this.state = new Map();
  }

  def(id) {
    const d = this.defs.get(id);
    if (!d) throw new Error(`unknown service ${id}`);
    return d;
  }

  /** Managed and running/starting? */
  owns(id) {
    const s = this.state.get(id);
    return Boolean(s && (s.status === "running" || s.status === "starting"));
  }

  /** Something devframes didn't start is serving it. Returns { pid?, comm? } or null. */
  async external(id) {
    const d = this.def(id);
    if (this.owns(id)) return null;
    if (d.port) return (await this.isUp(d)) ? {} : null;
    return this.findExternal(d);
  }

  /** Start `id` after its dependencies. Adopts an already-running copy instead of launching. */
  async start(id) {
    const d = this.def(id);
    const cur = this.state.get(id);
    if (cur?.status === "running") return cur;
    if (cur?.starting) return cur.starting;
    for (const dep of d.dependsOn) {
      try {
        await this.start(dep);
      } catch (err) {
        throw new Error(`${id} needs ${dep}: ${err.message}`);
      }
    }
    if (await this.external(id)) return { id, status: "running", external: true };

    const s = { id, status: "starting", handle: null, error: null, startedAt: this.now(), starting: null };
    this.state.set(id, s);
    this.emit("change", id, "starting");
    s.starting = (async () => {
      try {
        const handle = await this.launch(d);
        if (this.state.get(id) !== s) {
          handle.stop();
          throw new Error("stopped while starting");
        }
        s.handle = handle;
        s.status = "running";
        handle.onExit?.(() => {
          if (this.state.get(id) !== s) return;
          s.status = "error";
          s.error = "exited";
          s.handle = { ...handle, pid: null };
          this.emit("change", id, "exited");
        });
        this.emit("change", id, "started");
        return s;
      } catch (err) {
        if (this.state.get(id) === s) {
          s.status = "error";
          s.error = String(err?.message ?? err);
          this.emit("change", id, "error");
        }
        throw err;
      } finally {
        s.starting = null;
      }
    })();
    return s.starting;
  }

  /** Stop a service devframes started. Adopted (external) ones are left alone. */
  stop(id, reason = "stopped") {
    const s = this.state.get(id);
    if (!s) return false;
    this.state.delete(id);
    try {
      s.handle?.stop();
    } catch {
      /* gone */
    }
    this.emit("change", id, reason);
    return true;
  }

  async restart(id) {
    this.stop(id, "restarting");
    return this.start(id);
  }

  /** Every service, dependencies first. Failures are collected, not thrown. */
  async startAll() {
    const errors = {};
    for (const id of this.defs.keys()) await this.start(id).catch((err) => (errors[id] = err.message));
    return errors;
  }

  stopAll(reason = "stop all") {
    for (const id of [...this.state.keys()]) this.stop(id, reason);
  }

  /** OpenAPI summary for a running service, or null. Found: cached 30s; not found: 5s (a cold spec can be slow). */
  async docs(d, running) {
    if (!running) {
      this.docsCache.delete(d.id);
      return null;
    }
    const hit = this.docsCache.get(d.id);
    if (hit && this.now() - hit.at < (hit.docs ? 30_000 : 5_000)) return hit.docs;
    const docs = await this.probeDocs(d);
    this.docsCache.set(d.id, { at: this.now(), docs });
    return docs;
  }

  /** Status of every service for the UI. */
  async list() {
    const ports = await listeners();
    return Promise.all(
      [...this.defs.values()].map(async (d) => {
        const s = this.state.get(d.id);
        const managed = Boolean(s);
        let status = s?.status ?? "stopped";
        let owner = null;
        if (!managed || status === "error") {
          const ext = await this.external(d.id).catch(() => null);
          if (ext) {
            status = "running";
            owner = ext.pid ? ext : null;
          }
        }
        const external = status === "running" && !this.owns(d.id);
        if (d.port && ports.has(d.port)) owner = { ...ports.get(d.port), ...owner };
        // Port-less and managed: the real process, not the `sh -c` wrapper we spawned.
        if (!owner?.pid && d.match && this.owns(d.id)) owner = this.findExternal(d);
        if (!owner?.pid && s?.handle?.pid && status !== "error") owner = { pid: s.handle.pid, comm: comm(s.handle.pid) };
        const container = d.port && !owner?.pid && status !== "stopped" ? ((await dockerPorts()).get(d.port) ?? null) : null;
        return {
          id: d.id,
          name: d.name,
          port: d.port ?? null,
          url: d.url ?? (d.port && d.readyCheck === "http" ? `http://localhost:${d.port}` : null),
          dependsOn: d.dependsOn,
          status,
          external,
          // A port taken by something that isn't answering like the service would.
          portBusy: status === "stopped" && d.port && ports.has(d.port) ? ports.get(d.port) : null,
          pid: owner?.pid ?? null,
          comm: owner?.comm ?? null,
          container,
          cwd: owner?.pid ? processCwd(owner.pid) : null,
          startedAt: managed ? s.startedAt : null,
          error: status === "error" ? s?.error ?? null : null,
          log: s?.handle?.log ?? null,
          docs: await this.docs(d, status === "running"),
        };
      }),
    );
  }
}
