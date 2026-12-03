// Broker panel: what the dev message broker is doing.
//   Queues   depth per queue (flashes when it changes), click to peek at the
//            next messages; kombu routing (exchange → queue); unacked count
//   Pub/Sub  channels with subscriber counts
//   Live     every published message (PSUBSCRIBE *) or every command (MONITOR)

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null && k !== false) e.append(k);
  return e;
};

// Commands consumers run on a loop: hidden from the command feed by default.
const POLLING = new Set(["BRPOP", "BLPOP", "BRPOPLPUSH", "BLMOVE", "BZPOPMIN", "BZPOPMAX", "XREADGROUP", "XREAD", "PING", "INFO", "CLIENT", "SELECT", "SCAN", "TYPE", "LLEN", "XLEN", "PUBSUB", "SMEMBERS", "HLEN", "EXPIRE", "ZRANGEBYSCORE", "ZREVRANGEBYSCORE"]);
// Commands that move messages: highlighted in the feed.
const MOVES = new Set(["LPUSH", "RPUSH", "RPOP", "LPOP", "PUBLISH", "XADD", "ZADD", "HSET", "HDEL", "ZREM", "LREM", "SADD"]);
const MAX_EVENTS = 500;

const b = {
  tab: "queues",
  peek: null, // queue name being peeked
  peekData: null,
  prevDepth: new Map(),
  flash: new Map(), // queue -> { delta, until }
  live: { mode: "pubsub", source: null, events: [], paused: false, hidePolling: true, status: "" },
  root: null,
};

const fmt = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour12: false }) + `.${String(ms % 1000).padStart(3, "0")}`;

/** One line for the sidebar row. */
export function brokerSummary(snap, cfg) {
  const where = (() => {
    try {
      const u = new URL(cfg.url);
      return `${u.protocol.replace(":", "")} :${u.port || 6379}`;
    } catch {
      return cfg.url;
    }
  })();
  if (!snap) return where;
  if (!snap.up) return `${where} · down`;
  const waiting = snap.queues.reduce((a, q) => a + q.depth, 0);
  return `${where} · ${snap.queues.length} queue${snap.queues.length === 1 ? "" : "s"} · ${waiting} waiting`;
}

/** Stop the live feed (panel closed or switched away). */
export function stopBroker() {
  b.live.source?.close();
  b.live.source = null;
  b.live.status = "";
  b.root = null;
}

/** Build the panel once, then update its parts on every snapshot. */
export function renderBroker(body, snap, { refresh }) {
  if (b.root !== body || !body.querySelector(".broker")) {
    b.root = body;
    body.replaceChildren(
      el(
        "div",
        { className: "broker" },
        el("p", { className: "muted small", id: "brInfo" }),
        el(
          "div",
          { className: "seg tabs", role: "tablist" },
          ...[
            ["queues", "Queues"],
            ["pubsub", "Pub/Sub"],
            ["live", "Live"],
          ].map(([id, label]) => el("button", { className: b.tab === id ? "on" : "", value: id, onclick: () => setTab(id, snap, refresh) }, label)),
        ),
        el("div", { id: "brTab" }),
      ),
    );
    if (b.tab === "live") openLive();
  }
  b.snap = snap;
  $("brInfo").textContent = !snap
    ? "Connecting…"
    : snap.up
      ? `${snap.url} · Redis ${snap.server.version} · ${snap.server.clients} clients · ${snap.server.memory} · ${snap.server.opsPerSec} ops/s`
      : `${snap.url} · not reachable: ${snap.error}`;
  trackDepths(snap);
  if (b.tab === "queues") renderQueues(snap);
  if (b.tab === "pubsub") renderPubsub(snap);
  if (b.tab === "live" && !$("brTab").querySelector(".live")) renderLive();
}

function setTab(id, snap, refresh) {
  b.tab = id;
  for (const btn of b.root.querySelectorAll(".tabs button")) btn.classList.toggle("on", btn.value === id);
  $("brTab").replaceChildren();
  if (id === "live") openLive();
  else {
    b.live.source?.close();
    b.live.source = null;
  }
  renderBroker(b.root, b.snap ?? snap, { refresh });
}

function trackDepths(snap) {
  if (!snap?.up) return;
  const now = Date.now();
  for (const q of snap.queues) {
    const prev = b.prevDepth.get(q.name);
    if (prev != null && prev !== q.depth) b.flash.set(q.name, { delta: q.depth - prev, until: now + 4000 });
    b.prevDepth.set(q.name, q.depth);
  }
}

/* ── Queues ──────────────────────────────────────────────────── */

function renderQueues(snap) {
  const tab = $("brTab");
  if (!snap?.up) return tab.replaceChildren(el("p", { className: "muted small" }, "Broker not reachable."));
  const now = Date.now();
  const rows = snap.queues.map((q) => {
    const f = b.flash.get(q.name);
    const flash = f && f.until > now ? f : null;
    return el(
      "li",
      { className: `q${b.peek === q.name ? " open" : ""}`, onclick: () => togglePeek(q.name) },
      el("span", { className: "q-name", title: q.name }, q.label ?? q.name),
      flash ? el("span", { className: `q-delta ${flash.delta > 0 ? "up" : "down"}` }, `${flash.delta > 0 ? "+" : ""}${flash.delta}`) : null,
      el("span", { className: `q-depth${q.depth ? " some" : ""}` }, String(q.depth)),
    );
  });
  const parts = [
    section("Queues", snap.queues.length, snap.queues.length ? el("ul", { className: "q-list" }, ...rows) : el("p", { className: "muted small" }, "No list or stream keys.")),
  ];
  // Keep the peek section's node (and its open <details>) across refreshes.
  const oldPeek = $("brPeek");
  if (b.peek) parts.push(oldPeek?.dataset.key === b.peek && b.peekData ? oldPeek : peekView());
  if (snap.unacked != null) parts.push(section("Unacked", null, el("p", { className: "small" }, `${snap.unacked} delivered, not yet acknowledged (kombu "unacked")`)));
  if (snap.bindings.length) {
    parts.push(
      section(
        "Routing",
        snap.bindings.length,
        el(
          "ul",
          { className: "bind-list" },
          ...snap.bindings.map((x) =>
            el("li", {}, el("span", { className: "ex" }, x.exchange), " → ", el("span", { className: "qn" }, x.queue), x.routingKey ? el("span", { className: "muted" }, `  key ${x.routingKey}`) : null),
          ),
        ),
      ),
    );
  }
  if (snap.other.length) {
    parts.push(
      section(
        "Other keys",
        snap.other.length,
        el("ul", { className: "bind-list muted" }, ...snap.other.slice(0, 50).map((o) => el("li", {}, `${o.name} `, el("span", { className: "muted" }, o.type)))),
      ),
    );
  }
  if (snap.truncated) parts.push(el("p", { className: "muted small" }, "Showing the first 5,000 keys."));
  tab.replaceChildren(...parts);
  if (b.peek) loadPeek();
}

function togglePeek(name) {
  b.peek = b.peek === name ? null : name;
  b.peekData = null;
  renderQueues(b.snap);
}

async function loadPeek() {
  const name = b.peek;
  try {
    const res = await fetch(`/api/broker/peek?key=${encodeURIComponent(name)}&n=20`);
    const d = await res.json();
    if (!res.ok) throw new Error(d.error);
    if (b.peek !== name) return;
    const same = JSON.stringify(d) === JSON.stringify(b.peekData);
    b.peekData = d;
    if (!same) $("brPeek")?.replaceWith(peekView());
  } catch (err) {
    b.peekData = { error: err.message };
  }
}

function peekView() {
  const d = b.peekData;
  const title = `Next in ${b.peek}`;
  let content;
  if (!d) content = el("p", { className: "muted small" }, "Loading…");
  else if (d.error) content = el("p", { className: "err" }, d.error);
  else if (!d.messages.length) content = el("p", { className: "muted small" }, "Empty: consumers are keeping up (or nothing has been sent).");
  else content = el("ol", { className: "msg-list" }, ...d.messages.map((m) => messageView(m)));
  const sec = section(title, d?.messages?.length ?? null, content);
  sec.id = "brPeek";
  sec.dataset.key = b.peek;
  return sec;
}

function messageView(m) {
  const route = m.kombu ? [m.exchange && `exchange ${m.exchange}`, m.routingKey && `key ${m.routingKey}`].filter(Boolean).join(" · ") : null;
  const payload = m.kombu ? m.body : m.json ?? m.raw;
  const hint = payload && typeof payload === "object" ? typeHint(payload) : null;
  return el(
    "li",
    {},
    el("details", {}, el("summary", {}, hint ? el("strong", {}, hint) : null, route ? el("span", { className: "muted small" }, `  ${route}`) : null, !hint && !route ? el("span", { className: "muted" }, preview(payload)) : null), el("pre", { className: "json" }, fmt(payload))),
  );
}

/** What kind of message this is, from the usual field names. */
const typeHint = (o) => {
  const v = o.type ?? o.event ?? o.event_type ?? o.task ?? o.name ?? null;
  return v == null ? null : String(v);
};

const preview = (v) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
};

/* ── Pub/Sub ─────────────────────────────────────────────────── */

function renderPubsub(snap) {
  const tab = $("brTab");
  if (!snap?.up) return tab.replaceChildren(el("p", { className: "muted small" }, "Broker not reachable."));
  tab.replaceChildren(
    section(
      "Channels",
      snap.channels.length,
      snap.channels.length
        ? el("ul", { className: "q-list" }, ...snap.channels.map((c) => el("li", { className: "q static" }, el("span", { className: "q-name" }, c.name), el("span", { className: "q-depth some", title: "subscribers" }, `${c.subscribers} sub${c.subscribers === 1 ? "" : "s"}`))))
        : el("p", { className: "muted small" }, "No channel has a subscriber right now."),
    ),
    el("p", { className: "muted small" }, `${snap.patterns} pattern subscription${snap.patterns === 1 ? "" : "s"} (PSUBSCRIBE), including this panel's Live tab while it's open.`),
    el("p", { className: "muted small" }, "Live → Messages shows everything published, on any channel."),
  );
}

/* ── Live ────────────────────────────────────────────────────── */

function openLive() {
  const L = b.live;
  L.source?.close();
  L.events = [];
  L.status = "connecting…";
  const src = new EventSource(`/api/broker/stream?mode=${L.mode}`);
  L.source = src;
  src.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.kind === "open") L.status = "live";
    else if (ev.kind === "error" || ev.kind === "closed") L.status = ev.error ?? "closed";
    else if (!L.paused) {
      L.events.unshift(ev);
      if (L.events.length > MAX_EVENTS) L.events.length = MAX_EVENTS;
    }
    scheduleLive();
  };
  src.onerror = () => {
    L.status = "reconnecting…";
    scheduleLive();
  };
  renderLive();
}

let liveQueued = false;
function scheduleLive() {
  if (liveQueued) return;
  liveQueued = true;
  requestAnimationFrame(() => {
    liveQueued = false;
    if (b.tab === "live") renderLiveList();
  });
}

function renderLive() {
  const L = b.live;
  const tab = $("brTab");
  if (!tab) return;
  tab.replaceChildren(
    el(
      "div",
      { className: "live" },
      el(
        "div",
        { className: "live-bar" },
        el(
          "div",
          { className: "seg" },
          ...[
            ["pubsub", "Messages"],
            ["monitor", "Commands"],
          ].map(([id, label]) =>
            el(
              "button",
              {
                className: L.mode === id ? "on" : "",
                title: id === "monitor" ? "Every command any client sends (MONITOR). Dev only: it slows Redis." : "Everything published on any channel (PSUBSCRIBE *)",
                onclick: () => {
                  if (L.mode === id) return;
                  L.mode = id;
                  openLive();
                },
              },
              label,
            ),
          ),
        ),
        L.mode === "monitor"
          ? el("label", { className: "small" }, el("input", { type: "checkbox", checked: L.hidePolling, onchange: (e) => ((L.hidePolling = e.target.checked), renderLiveList()) }), " hide polling")
          : null,
        el("button", { className: "btn", onclick: (e) => ((L.paused = !L.paused), (e.target.textContent = L.paused ? "Resume" : "Pause")) }, L.paused ? "Resume" : "Pause"),
        el("button", { className: "btn", onclick: () => ((L.events = []), renderLiveList()) }, "Clear"),
        el("span", { className: "muted small", id: "brLiveStatus" }),
      ),
      el("ol", { className: "feed", id: "brFeed" }),
    ),
  );
  renderLiveList();
}

function renderLiveList() {
  const L = b.live;
  const feed = $("brFeed");
  if (!feed) return;
  $("brLiveStatus").textContent = L.status;
  const shown = L.events.filter((e) => !(e.kind === "command" && L.hidePolling && POLLING.has(String(e.args[0]).toUpperCase())));
  if (!shown.length) {
    feed.replaceChildren(
      el(
        "li",
        { className: "muted small empty-feed" },
        L.mode === "monitor"
          ? `Waiting for commands${L.hidePolling ? " (consumer polling hidden)" : ""}. Do something in a preview that sends an event.`
          : "Waiting for published messages. Queue traffic (LPUSH/BRPOP) isn't pub/sub: switch to Commands to see it.",
      ),
    );
    return;
  }
  feed.replaceChildren(...shown.slice(0, 200).map(eventView));
}

function eventView(e) {
  if (e.kind === "command") {
    const [cmd, ...args] = e.args;
    const name = String(cmd).toUpperCase();
    const full = args.find((a) => a.startsWith("{"));
    const decoded = full ? decode(full) : null;
    // A message argument reads as its type (kombu body unwrapped), not its JSON.
    const hint = decoded && typeof decoded === "object" ? typeHint(decoded.body && typeof decoded.body === "object" ? decoded.body : decoded) : null;
    const body = args.map((a) => (a === full ? (hint ? `⟨${hint}⟩` : a.length > 120 ? `${a.slice(0, 120)}…` : a) : a.length > 160 ? `${a.slice(0, 160)}…` : a)).join(" ");
    return el(
      "li",
      { className: `ev${MOVES.has(name) ? " move" : ""}` },
      el("span", { className: "ev-time" }, time(e.at)),
      el("span", { className: "ev-cmd" }, name),
      full
        ? el("details", {}, el("summary", {}, el("span", { className: "ev-args" }, body.replace(/\x06\x16/g, "·"))), el("pre", { className: "json" }, fmt(decoded)))
        : el("span", { className: "ev-args" }, body.replace(/\x06\x16/g, "·")),
      el("span", { className: "ev-addr muted" }, e.addr),
    );
  }
  const payload = e.kombu ? e.body : e.json ?? e.data;
  return el(
    "li",
    { className: "ev move" },
    el("span", { className: "ev-time" }, time(e.at)),
    el("span", { className: "ev-cmd" }, e.channel),
    el("details", {}, el("summary", {}, el("span", { className: "ev-args" }, preview(payload))), el("pre", { className: "json" }, fmt(payload))),
  );
}

/** Pretty-print a JSON argument, unwrapping a kombu envelope's base64 body. */
function decode(s) {
  try {
    const v = JSON.parse(s);
    if (v?.properties?.body_encoding === "base64" && typeof v.body === "string") {
      const text = new TextDecoder().decode(Uint8Array.from(atob(v.body), (c) => c.charCodeAt(0)));
      try {
        return { ...v, body: JSON.parse(text) };
      } catch {
        return { ...v, body: text };
      }
    }
    return v;
  } catch {
    return s;
  }
}

function section(title, count, body) {
  return el("section", { className: "changes-section" }, el("h3", {}, title, count != null ? el("span", { className: "count" }, ` ${count}`) : null), body);
}
