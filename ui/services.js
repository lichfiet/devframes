// Services section (sidebar) + the side panel it opens: a service's details
// and log, or the broker (queues, routing, pub/sub, live feed).

import { closeChanges } from "./changes.js";
import { renderBroker, brokerSummary, stopBroker } from "./broker.js";

const $ = (id) => document.getElementById(id);
const api = async (method, path) => {
  const res = await fetch(path, { method });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body;
};
export const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null && k !== false) e.append(k);
  return e;
};

const st = {
  config: null,
  services: [],
  broker: null, // last snapshot (for the sidebar row)
  pending: new Map(), // id -> "starting" | "stopping"
  errors: new Map(),
  panel: null, // { kind: "service", id, tab: "log"|"docs" } | { kind: "broker" }
  timer: null,
};

function ago(ms) {
  if (!ms) return "";
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return `${Math.max(1, Math.round(s))}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

const statusOf = (s) => st.pending.get(s.id) ?? s.status;

// Same icons as the session rows (app.js).
const svg = (d) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("width", "15");
  s.setAttribute("height", "15");
  s.innerHTML = `<path d="${d}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  return s;
};
const ICON = { play: "M7 5l12 7-12 7z", stop: "M7 7h10v10H7z" };

/* ── Sidebar ─────────────────────────────────────────────────── */

function serviceMeta(s) {
  const bits = [];
  if (s.port) bits.push(`:${s.port}`);
  if (s.external) bits.push("adopted");
  if (s.container) bits.push(`docker ${s.container}`);
  else if (s.comm || s.pid) bits.push([s.comm, s.pid].filter(Boolean).join(" "));
  if (s.docs) bits.push("API docs");
  if (s.portBusy) bits.push(`port held by ${s.portBusy.comm ?? "?"} ${s.portBusy.pid ?? ""}`.trim());
  return bits.join(" · ");
}

function render() {
  const sec = $("services");
  const has = st.config.services.length || st.config.broker;
  sec.hidden = !has;
  if (!has) return;
  const rows = st.services.map((s) => {
    const status = statusOf(s);
    const on = status === "running" || status === "starting";
    const busy = st.pending.has(s.id);
    return el(
      "li",
      {
        className: `row svc${st.panel?.kind === "service" && st.panel.id === s.id ? " active" : ""}`,
        title: [s.cwd && `cwd ${s.cwd}`, s.dependsOn.length && `needs ${s.dependsOn.join(", ")}`, "Click for details and log"].filter(Boolean).join("\n"),
        onclick: () => openPanel({ kind: "service", id: s.id }),
      },
      el("span", { className: `dot ${status === "stopping" ? "starting" : status}${s.external ? " ext" : ""}`, title: s.external ? "running (started outside devframes)" : status }),
      el("div", { className: "row-main" }, el("div", { className: "row-title" }, s.name), el("div", { className: "row-meta" }, serviceMeta(s))),
      el(
        "div",
        { className: "row-actions" },
        s.url && on ? el("a", { className: "icon-btn", href: s.url, target: "_blank", rel: "noreferrer", title: s.url, onclick: (e) => e.stopPropagation() }, "↗") : null,
        s.external
          ? null
          : el(
              "button",
              {
                className: "icon-btn",
                disabled: busy,
                title: on ? `Stop ${s.name}` : `Start ${s.name}${s.dependsOn.length ? ` (and ${s.dependsOn.join(", ")})` : ""}`,
                "aria-label": on ? `Stop ${s.name}` : `Start ${s.name}`,
                onclick: (e) => (e.stopPropagation(), on ? stopSvc(s.id) : startSvc(s.id)),
              },
              svg(on ? ICON.stop : ICON.play),
            ),
      ),
      st.errors.get(s.id) || s.error ? el("div", { className: "err" }, st.errors.get(s.id) || s.error) : null,
    );
  });
  if (st.config.broker) {
    const b = st.broker;
    rows.push(
      el(
        "li",
        {
          className: `row svc${st.panel?.kind === "broker" ? " active" : ""}`,
          title: `${st.config.broker.url}\nClick for queues, routing, pub/sub and the live feed`,
          onclick: () => openPanel({ kind: "broker" }),
        },
        el("span", { className: `dot ${b?.up ? "running" : b ? "error" : ""}` }),
        el("div", { className: "row-main" }, el("div", { className: "row-title" }, "Broker"), el("div", { className: "row-meta" }, brokerSummary(b, st.config.broker))),
        el("div", { className: "row-actions" }),
      ),
    );
  }
  $("serviceList").replaceChildren(...rows);
  const stopped = st.services.filter((s) => statusOf(s) !== "running" && statusOf(s) !== "starting");
  $("svcStartAll").disabled = !stopped.length || st.pending.has("*");
  $("svcStartAll").textContent = st.pending.has("*") ? "Starting…" : stopped.length ? "▶ Start all" : "All up";
}

async function refresh() {
  try {
    const [{ services }, broker] = await Promise.all([
      api("GET", "/api/services"),
      st.config.broker ? api("GET", "/api/broker").catch((err) => ({ up: false, error: err.message })) : null,
    ]);
    st.services = services;
    st.broker = broker;
  } catch {
    /* devframes restarting */
  }
  render();
  if (st.panel?.kind === "service") renderServicePanel();
  if (st.panel?.kind === "broker") renderBroker($("svcBody"), st.broker, { refresh });
}

async function act(id, label, fn) {
  st.pending.set(id, label);
  st.errors.delete(id);
  render();
  try {
    await fn();
  } catch (err) {
    st.errors.set(id, err.message);
  } finally {
    st.pending.delete(id);
    await refresh();
  }
}
const startSvc = (id) => act(id, "starting", () => api("POST", `/api/service/start?id=${encodeURIComponent(id)}`));
const stopSvc = (id) => act(id, "stopping", () => api("POST", `/api/service/stop?id=${encodeURIComponent(id)}`));
const restartSvc = (id) => act(id, "starting", () => api("POST", `/api/service/restart?id=${encodeURIComponent(id)}`));

/* ── Side panel ──────────────────────────────────────────────── */

function openPanel(p) {
  closeChanges();
  if (st.panel?.kind === "broker" && p.kind !== "broker") stopBroker();
  st.panel = p;
  $("svcPanel").hidden = false;
  $("svcPanel").style.top = `${document.querySelector(".toolbar")?.offsetHeight ?? 48}px`;
  $("svcBody").replaceChildren();
  $("svcPanel").classList.toggle("wide", p.kind === "broker" || p.tab === "docs");
  render();
  if (p.kind === "service") {
    renderServicePanel();
    if (p.tab !== "docs") loadLog(true);
  } else {
    $("svcTitle").textContent = "Broker";
    renderBroker($("svcBody"), st.broker, { refresh });
  }
  clearInterval(st.timer);
  st.timer = setInterval(() => st.panel?.kind === "service" && st.panel.tab !== "docs" && loadLog(false), 2000);
}

export function closePanel() {
  if (!st.panel) return;
  if (st.panel.kind === "broker") stopBroker();
  st.panel = null;
  $("svcPanel").hidden = true;
  clearInterval(st.timer);
  render();
}

function renderServicePanel() {
  const s = st.services.find((x) => x.id === st.panel.id);
  if (!s) return;
  $("svcTitle").textContent = s.name;
  const status = statusOf(s);
  const on = status === "running" || status === "starting";
  const facts = [
    ["Status", `${status}${s.external ? " (started outside devframes: adopted, not stopped by it)" : ""}${s.startedAt && on && !s.external ? `, up ${ago(s.startedAt)}` : ""}`],
    s.port ? ["Port", s.url ? el("a", { href: s.url, target: "_blank", rel: "noreferrer" }, `:${s.port}`) : `:${s.port}`] : null,
    s.container ? ["Container", `${s.container} (docker)`] : null,
    s.pid ? ["Process", `${s.comm ?? ""} ${s.pid}`.trim()] : null,
    s.cwd ? ["Runs from", s.cwd] : null,
    s.dependsOn.length ? ["Needs", s.dependsOn.join(", ")] : null,
    s.portBusy ? ["Port held by", `${s.portBusy.comm ?? "?"} ${s.portBusy.pid ?? ""} (not answering as ${s.name})`] : null,
  ].filter(Boolean);
  let head = $("svcBody").querySelector(".svc-head");
  const next = el(
    "div",
    { className: "svc-head" },
    el("dl", { className: "facts" }, ...facts.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])),
    s.error || st.errors.get(s.id) ? el("p", { className: "err" }, st.errors.get(s.id) || s.error) : null,
    s.external
      ? null
      : el(
          "div",
          { className: "combine-actions" },
          el("button", { className: "btn", disabled: st.pending.has(s.id), onclick: () => (on ? stopSvc(s.id) : startSvc(s.id)) }, on ? "Stop" : "Start"),
          on ? el("button", { className: "btn", disabled: st.pending.has(s.id), onclick: () => restartSvc(s.id) }, "Restart") : null,
        ),
  );
  if (head) head.replaceWith(next);
  else $("svcBody").append(next);

  // Log, or the API docs when the service serves an OpenAPI spec.
  if (st.panel.tab === "docs" && !s.docs) return setTab("log");
  const tabs = s.docs
    ? el(
        "div",
        { className: "svc-tabs" },
        el(
          "div",
          { className: "seg tabs", role: "tablist" },
          el("button", { className: st.panel.tab !== "docs" ? "on" : "", onclick: () => setTab("log") }, "Log"),
          el("button", { className: st.panel.tab === "docs" ? "on" : "", title: `${s.docs.title ?? s.name} ${s.docs.version ?? ""}`.trim(), onclick: () => setTab("docs") }, `API docs · ${s.docs.paths}`),
        ),
        st.panel.tab === "docs" ? el("a", { className: "muted small", href: docsUrl(s), target: "_blank", rel: "noreferrer" }, "Open in a tab ↗") : null,
      )
    : el("h3", { className: "sub" }, "Log");
  const oldTabs = $("svcBody").querySelector(".svc-tabs, h3.sub");
  if (oldTabs) oldTabs.replaceWith(tabs);
  else $("svcBody").append(tabs);

  const want = st.panel.tab === "docs" ? "svcDocs" : "svcLog";
  if (!$(want)) {
    $("svcBody").querySelector("#svcLog, #svcDocs")?.remove();
    $("svcBody").append(
      want === "svcDocs" ? el("iframe", { id: "svcDocs", className: "docs-frame", src: docsUrl(s), title: `${s.name} API docs` }) : el("pre", { className: "log", id: "svcLog" }, "…"),
    );
  }
}

const docsUrl = (s) => `apidocs.html?id=${encodeURIComponent(s.id)}&spec=${encodeURIComponent(s.docs.path)}`;

function setTab(tab) {
  if (st.panel?.kind !== "service") return;
  st.panel.tab = tab;
  $("svcPanel").classList.toggle("wide", tab === "docs");
  renderServicePanel();
  if (tab === "log") loadLog(true);
}

async function loadLog(jump) {
  const id = st.panel?.id;
  const pre = $("svcLog");
  if (!id || !pre) return;
  const svc = st.services.find((x) => x.id === id);
  try {
    const { lines } = await api("GET", `/api/service/log?id=${encodeURIComponent(id)}&lines=400`);
    if (st.panel?.id !== id) return;
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    pre.textContent = lines.length
      ? lines.join("\n")
      : svc?.external
        ? "Started outside devframes, so its output isn't captured here. Stop it where it runs and start it from devframes to see its log."
        : "No output yet.";
    if (jump || atBottom) pre.scrollTop = pre.scrollHeight;
  } catch (err) {
    pre.textContent = err.message;
  }
}

/* ── Boot ────────────────────────────────────────────────────── */

export function initServices(config) {
  st.config = config;
  if (!config.services.length && !config.broker) return;
  st.services = config.services.map((s) => ({ ...s, status: "stopped", dependsOn: [] }));
  $("svcStartAll").hidden = !config.services.length;
  $("svcStartAll").onclick = () => act("*", "starting", () => api("POST", "/api/services/startAll").then((r) => {
    for (const [id, msg] of Object.entries(r.errors ?? {})) st.errors.set(id, msg);
  }));
  $("svcClose").onclick = closePanel;
  // Changes and this panel share the right edge: opening Changes closes this.
  $("changesBtn").addEventListener("click", closePanel);
  addEventListener("keydown", (e) => e.key === "Escape" && !$("svcPanel").hidden && closePanel());
  render();
  refresh();
  setInterval(refresh, 2500);
}
