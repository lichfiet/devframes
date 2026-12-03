import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReply, encodeCommand, parseRedisUrl, RedisError } from "../src/redis.mjs";
import { decodeMessage, parseKombuBinding, parseMonitorLine, parseInfo } from "../src/broker.mjs";

test("RESP: encodes commands and parses every reply type", () => {
  assert.equal(encodeCommand(["LLEN", "q"]), "*2\r\n$4\r\nLLEN\r\n$1\r\nq\r\n");
  assert.equal(encodeCommand(["SET", "k", "é"]), "*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$2\r\né\r\n");
  const buf = Buffer.from("+OK\r\n:42\r\n$5\r\nhello\r\n$-1\r\n*2\r\n$1\r\na\r\n:1\r\n-ERR nope\r\n");
  const out = [];
  let at = 0;
  for (let r; (r = parseReply(buf, at)); at = r.next) out.push(r.value);
  assert.deepEqual(out.slice(0, 5), ["OK", 42, "hello", null, ["a", 1]]);
  assert.ok(out[5] instanceof RedisError);
  assert.equal(at, buf.length);
});

test("RESP: an incomplete reply waits for more bytes", () => {
  assert.equal(parseReply(Buffer.from("$5\r\nhel")), null);
  assert.equal(parseReply(Buffer.from("*2\r\n$1\r\na\r\n")), null);
  // multi-byte UTF-8 is counted in bytes
  assert.deepEqual(parseReply(Buffer.from("$2\r\né\r\n")).value, "é");
});

test("redis URLs", () => {
  assert.deepEqual(parseRedisUrl("redis://localhost:6379/2"), { host: "localhost", port: 6379, db: 2, username: null, password: null });
  assert.equal(parseRedisUrl("redis://:s3cret@h").password, "s3cret");
});

test("kombu envelopes decode to their JSON body and routing", () => {
  const body = Buffer.from(JSON.stringify({ type: "lesson.completed", user: "u1" })).toString("base64");
  const raw = JSON.stringify({
    body,
    "content-encoding": "utf-8",
    "content-type": "application/json",
    headers: {},
    properties: { body_encoding: "base64", delivery_info: { exchange: "lingo", routing_key: "events" } },
  });
  const m = decodeMessage(raw);
  assert.equal(m.kombu, true);
  assert.equal(m.exchange, "lingo");
  assert.equal(m.routingKey, "events");
  assert.deepEqual(m.body, { type: "lesson.completed", user: "u1" });
  assert.deepEqual(decodeMessage('{"a":1}'), { json: { a: 1 } });
  assert.deepEqual(decodeMessage("plain"), { raw: "plain" });
});

test("kombu bindings and MONITOR lines", () => {
  assert.deepEqual(parseKombuBinding("lingo", "events\x06\x16\x06\x16lingo-events"), {
    exchange: "lingo",
    routingKey: "events",
    pattern: "",
    queue: "lingo-events",
  });
  const ev = parseMonitorLine('1700000000.123456 [0 127.0.0.1:54321] "LPUSH" "q" "{\\"a\\":1}\\n"');
  assert.deepEqual(ev, { at: 1700000000123, db: 0, addr: "127.0.0.1:54321", args: ["LPUSH", "q", '{"a":1}\n'] });
  assert.equal(parseMonitorLine("OK"), null);
});

test("INFO parsing", () => {
  assert.deepEqual(parseInfo("# Server\r\nredis_version:7.2.4\r\nconnected_clients:3\r\n"), {
    redis_version: "7.2.4",
    connected_clients: "3",
  });
});

test("kombu priority sub-queues get a readable label", async () => {
  const { queueLabel } = await import("../src/broker.mjs");
  assert.equal(queueLabel("lingo-events\x06\x163"), "lingo-events · priority 3");
  assert.equal(queueLabel("jobs"), "jobs");
});
