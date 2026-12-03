/**
 * A tiny Redis client (RESP2), enough for the broker panel: request/reply
 * commands, plus the push modes (PSUBSCRIBE, MONITOR) where replies arrive
 * with no command waiting. No dependencies, by design.
 *
 *   const r = await RedisClient.connect("redis://localhost:6379/0");
 *   await r.command("LLEN", "jobs");
 *   r.onPush((msg) => ...); await r.command("MONITOR");
 *   r.close();
 */
import { connect } from "node:net";

export class RedisError extends Error {}

/** `redis://[user:pass@]host[:port][/db]` → { host, port, db, username, password }. */
export function parseRedisUrl(url = "redis://localhost:6379/0") {
  const u = new URL(url);
  return {
    host: u.hostname || "localhost",
    port: Number(u.port || 6379),
    db: Number(u.pathname.replace(/^\//, "") || 0),
    username: u.username ? decodeURIComponent(u.username) : null,
    password: u.password ? decodeURIComponent(u.password) : null,
  };
}

/** Encode one command as a RESP array of bulk strings. */
export function encodeCommand(args) {
  let out = `*${args.length}\r\n`;
  for (const a of args) {
    const s = String(a);
    out += `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
  }
  return out;
}

/**
 * Parse one reply from `buf` at `offset`. Returns `{ value, next }`, or null
 * when the buffer doesn't hold a whole reply yet. Error replies parse to a
 * RedisError value (not thrown), so one bad reply can't desync the stream.
 */
export function parseReply(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const eol = buf.indexOf("\r\n", offset);
  if (eol < 0) return null;
  const type = String.fromCharCode(buf[offset]);
  const line = buf.toString("utf8", offset + 1, eol);
  const after = eol + 2;
  switch (type) {
    case "+":
      return { value: line, next: after };
    case "-":
      return { value: new RedisError(line), next: after };
    case ":":
      return { value: Number(line), next: after };
    case "$": {
      const len = Number(line);
      if (len < 0) return { value: null, next: after };
      if (buf.length < after + len + 2) return null;
      return { value: buf.toString("utf8", after, after + len), next: after + len + 2 };
    }
    case "*": {
      const n = Number(line);
      if (n < 0) return { value: null, next: after };
      const items = [];
      let at = after;
      for (let i = 0; i < n; i++) {
        const r = parseReply(buf, at);
        if (!r) return null;
        items.push(r.value);
        at = r.next;
      }
      return { value: items, next: at };
    }
    default:
      throw new RedisError(`bad RESP type byte ${JSON.stringify(type)}`);
  }
}

export class RedisClient {
  /** Connect, AUTH and SELECT as the URL says. Rejects if Redis isn't reachable. */
  static async connect(url, { timeoutMs = 2_000 } = {}) {
    const opts = parseRedisUrl(url);
    const sock = await new Promise((resolve, reject) => {
      const s = connect({ host: opts.host, port: opts.port });
      const fail = (err) => (s.destroy(), reject(err));
      s.setTimeout(timeoutMs, () => fail(new Error(`redis ${opts.host}:${opts.port}: connect timed out`)));
      s.once("error", fail);
      s.once("connect", () => {
        s.setTimeout(0);
        s.off("error", fail);
        resolve(s);
      });
    });
    const client = new RedisClient(sock);
    if (opts.password) {
      await client.command("AUTH", ...(opts.username ? [opts.username] : []), opts.password);
    }
    if (opts.db) await client.command("SELECT", opts.db);
    return client;
  }

  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.pending = [];
    this.pushHandlers = [];
    this.closed = false;
    this.localPort = sock.localPort;
    this.closeHandlers = [];
    sock.on("data", (chunk) => this.#onData(chunk));
    let ended = false;
    const end = (err) => {
      this.closed = true;
      if (ended) return;
      ended = true;
      for (const p of this.pending.splice(0)) p.reject(err ?? new Error("redis connection closed"));
      for (const fn of this.closeHandlers) fn(err);
    };
    sock.on("error", end);
    sock.on("close", () => end());
  }

  #onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let at = 0;
    while (true) {
      const r = parseReply(this.buf, at);
      if (!r) break;
      at = r.next;
      const waiting = this.pending.shift();
      if (waiting) {
        if (r.value instanceof RedisError) waiting.reject(r.value);
        else waiting.resolve(r.value);
      } else {
        for (const fn of this.pushHandlers) fn(r.value);
      }
    }
    this.buf = this.buf.subarray(at);
  }

  command(...args) {
    if (this.closed) return Promise.reject(new Error("redis connection closed"));
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.sock.write(encodeCommand(args));
    });
  }

  /** Replies that arrive with no command waiting (pub/sub messages, MONITOR lines). */
  onPush(fn) {
    this.pushHandlers.push(fn);
  }

  onClose(fn) {
    this.closeHandlers.push(fn);
  }

  close() {
    this.closed = true;
    this.sock.destroy();
  }
}
