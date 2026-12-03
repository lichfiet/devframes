/**
 * Broker panel backend (Redis). Shows what a dev message broker is doing:
 *
 *   - queues: list and stream keys with their depth (Celery/kombu, RQ, Bull
 *     and most job libraries keep queues as Redis lists)
 *   - bindings: kombu's exchange → queue routing table (`_kombu.binding.*`)
 *   - pub/sub: active channels with subscriber counts
 *   - peek: the next messages waiting on a queue, kombu envelopes decoded
 *   - live: a stream of pub/sub messages (PSUBSCRIBE) or every command (MONITOR)
 *
 * Config: `broker: { type: "redis", url: "redis://localhost:6379/0" }`.
 */
import { RedisClient } from "./redis.mjs";

const SCAN_LIMIT = 5_000; // keys; a dev broker has a handful, this guards a shared db
const KOMBU_BINDING = "_kombu.binding.";
const KOMBU_SEP = "\x06\x16";

/** kombu priority sub-queues are "<queue>\x06\x16<n>": show "<queue> · priority <n>". */
export function queueLabel(key) {
  const [q, pri] = key.split(KOMBU_SEP);
  return pri != null ? `${q} · priority ${pri}` : key;
}

/** Parse `INFO` text into { key: value }. */
export function parseInfo(text) {
  const out = {};
  for (const line of String(text ?? "").split("\r\n")) {
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

/** A kombu binding set member: "routing_key\x06\x16pattern\x06\x16queue". */
export function parseKombuBinding(exchange, member) {
  const [routingKey = "", pattern = "", queue = ""] = member.split(KOMBU_SEP);
  return { exchange, routingKey, pattern, queue };
}

/**
 * Make a queued message readable. kombu's Redis transport wraps the body in a
 * JSON envelope with a base64 body; decode that, and parse JSON bodies.
 */
export function decodeMessage(raw) {
  let env;
  try {
    env = JSON.parse(raw);
  } catch {
    return { raw };
  }
  if (!env || typeof env !== "object" || !("body" in env) || !("properties" in env)) return { json: env };
  let body = env.body;
  if (env.properties?.body_encoding === "base64" && typeof body === "string") {
    body = Buffer.from(body, "base64").toString("utf8");
  }
  if (typeof body === "string" && /json/.test(env["content-type"] ?? "")) {
    try {
      body = JSON.parse(body);
    } catch {
      /* leave as text */
    }
  }
  const di = env.properties?.delivery_info ?? {};
  return {
    kombu: true,
    exchange: di.exchange ?? null,
    routingKey: di.routing_key ?? null,
    contentType: env["content-type"] ?? null,
    headers: env.headers ?? {},
    body,
  };
}

/**
 * One MONITOR line: `1700000000.123456 [0 127.0.0.1:54321] "LPUSH" "q" "x"`.
 * Returns { at, db, addr, args } or null.
 */
export function parseMonitorLine(line) {
  const m = /^(\d+\.\d+) \[(\d+) ([^\]]+)\] (.*)$/.exec(line);
  if (!m) return null;
  const args = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let a;
  while ((a = re.exec(m[4]))) args.push(unescapeMonitor(a[1]));
  return { at: Math.round(Number(m[1]) * 1000), db: Number(m[2]), addr: m[3], args };
}

function unescapeMonitor(s) {
  return s.replace(/\\(x[0-9a-fA-F]{2}|.)/g, (_, e) => {
    if (e[0] === "x" && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    return { n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b" }[e] ?? e;
  });
}

export class Broker {
  constructor({ url = "redis://localhost:6379/0", connect = RedisClient.connect } = {}) {
    this.url = url;
    this.connect = connect;
    this.client = null;
    this.connecting = null;
  }

  /** The shared client for snapshot/peek (reconnects after a drop). */
  async conn() {
    if (this.client && !this.client.closed) return this.client;
    this.connecting ??= this.connect(this.url)
      .then(async (c) => {
        // The address Redis sees for us (behind Docker's proxy it isn't our
        // local port), so the MONITOR feed can leave out our own polling.
        c.addr = await c
          .command("CLIENT", "INFO")
          .then((info) => /(?:^| )addr=(\S+)/.exec(info)?.[1] ?? null)
          .catch(() => null);
        await c.command("CLIENT", "SETNAME", "devframes").catch(() => {});
        return (this.client = c);
      })
      .finally(() => (this.connecting = null));
    return this.connecting;
  }

  /** Is this MONITOR address our own polling connection? */
  isOwn(addr) {
    const c = this.client;
    if (!c || c.closed) return false;
    return c.addr ? addr === c.addr : addr.endsWith(`:${c.localPort}`);
  }

  async snapshot() {
    let r;
    try {
      r = await this.conn();
    } catch (err) {
      return { url: this.url, up: false, error: err.message };
    }
    const info = parseInfo(await r.command("INFO"));
    const keys = [];
    let cursor = "0";
    do {
      const [next, batch] = await r.command("SCAN", cursor, "COUNT", 500);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0" && keys.length < SCAN_LIMIT);

    const types = await Promise.all(keys.map((k) => r.command("TYPE", k)));
    const queues = [];
    const bindings = [];
    const other = [];
    await Promise.all(
      keys.map(async (key, i) => {
        const type = types[i];
        if (type === "list") queues.push({ name: key, label: queueLabel(key), type, depth: await r.command("LLEN", key) });
        else if (type === "stream") queues.push({ name: key, label: key, type, depth: await r.command("XLEN", key) });
        else if (type === "set" && key.startsWith(KOMBU_BINDING)) {
          const exchange = key.slice(KOMBU_BINDING.length);
          for (const m of await r.command("SMEMBERS", key)) bindings.push(parseKombuBinding(exchange, m));
        } else other.push({ name: key, type });
      }),
    );
    // Queues that are bound but empty have no list key; still show them.
    for (const b of bindings) {
      if (b.queue && !queues.some((q) => q.name === b.queue)) queues.push({ name: b.queue, label: b.queue, type: "list", depth: 0 });
    }
    queues.sort((a, b) => a.name.localeCompare(b.name));
    bindings.sort((a, b) => `${a.exchange}${a.queue}`.localeCompare(`${b.exchange}${b.queue}`));
    other.sort((a, b) => a.name.localeCompare(b.name));

    const channels = await r.command("PUBSUB", "CHANNELS", "*");
    const numsub = channels.length ? await r.command("PUBSUB", "NUMSUB", ...channels) : [];
    const subs = [];
    for (let i = 0; i < numsub.length; i += 2) subs.push({ name: numsub[i], subscribers: numsub[i + 1] });
    subs.sort((a, b) => a.name.localeCompare(b.name));
    const unacked = other.some((o) => o.name === "unacked" && o.type === "hash") ? await r.command("HLEN", "unacked") : null;

    return {
      url: this.url,
      up: true,
      server: {
        version: info.redis_version ?? null,
        clients: Number(info.connected_clients ?? 0),
        memory: info.used_memory_human ?? null,
        uptimeS: Number(info.uptime_in_seconds ?? 0),
        opsPerSec: Number(info.instantaneous_ops_per_sec ?? 0),
      },
      queues,
      bindings,
      channels: subs,
      patterns: await r.command("PUBSUB", "NUMPAT"),
      unacked,
      other,
      truncated: keys.length >= SCAN_LIMIT,
    };
  }

  /**
   * The next `n` messages a consumer would take from a list queue. kombu and
   * most libraries LPUSH and (B)RPOP, so the oldest is at the right: we return
   * oldest first. Streams return their oldest entries.
   */
  async peek(key, n = 20) {
    const r = await this.conn();
    const type = await r.command("TYPE", key);
    if (type === "list") {
      const raw = await r.command("LRANGE", key, -n, -1);
      return { key, type, messages: raw.reverse().map((m) => ({ raw: m, ...decodeMessage(m) })) };
    }
    if (type === "stream") {
      const entries = await r.command("XRANGE", key, "-", "+", "COUNT", n);
      return {
        key,
        type,
        messages: entries.map(([id, fields]) => {
          const obj = {};
          for (let i = 0; i < fields.length; i += 2) obj[fields[i]] = fields[i + 1];
          return { id, json: obj };
        }),
      };
    }
    return { key, type, messages: [] };
  }

  /**
   * Live feed on a dedicated connection. mode "pubsub" → every published
   * message; "monitor" → every command any client runs (minus our own polls).
   * Returns a stop function.
   */
  async stream(mode, send) {
    const r = await this.connect(this.url);
    r.onClose(() => send({ kind: "closed" }));
    if (mode === "monitor") {
      r.onPush((line) => {
        const ev = typeof line === "string" ? parseMonitorLine(line) : null;
        if (!ev) return;
        if (this.isOwn(ev.addr)) return;
        send({ kind: "command", ...ev });
      });
      await r.command("MONITOR");
    } else {
      r.onPush((msg) => {
        if (Array.isArray(msg) && msg[0] === "pmessage") {
          send({ kind: "message", at: Date.now(), pattern: msg[1], channel: msg[2], data: msg[3], ...decodeMessage(msg[3]) });
        }
      });
      await r.command("PSUBSCRIBE", "*");
    }
    return () => r.close();
  }

  close() {
    this.client?.close();
    this.client = null;
  }
}
