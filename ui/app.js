// devframes UI — plain ES module, no build step.
//
// Every RUNNING session keeps its own mounted set of iframes (one per
// viewport). Switching sessions only toggles which set is visible, so each
// session keeps its route, scroll position and open dialogs. Stopped sessions
// have no frames at all.

import { initChanges, openChanges, changesFollow } from "./changes.js";
import { initServices, closePanel } from "./services.js";

const $ = (id) => document.getElementById(id);
const api = async (method, path) => {
  const res = await fetch(path, { method });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body;
};

const state = {
  config: null,
  sessions: [],
  active: null,
  visible: null, // Set of viewport names shown
  pending: new Set(), // ids with a start/stop request in flight
  errors: new Map(),
};
const pairs = new Map();

/* ── Rotation + size presets (per viewport, remembered) ──────── */
const load = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key) || "") ?? fallback; } catch { return fallback; }
};
const save = (key, v) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} };
const rotated = new Set(load("devframes.rotated", []));
const chosen = load("devframes.preset", {}); // viewport name -> preset id
/** The preset in force for a viewport: the saved pick, else the one matching its configured size, else none. */
function presetOf(vp) {
  const list = vp.presets ?? [];
  return list.find((p) => p.id === chosen[vp.name]) ?? list.find((p) => p.width === vp.width && p.height === vp.height) ?? null;
}
/** Effective size: preset (or configured) size, swapped when rotated. */
function dims(vp) {
  const base = presetOf(vp) ?? vp;
  return rotated.has(vp.name) ? { w: base.height, h: base.width } : { w: base.width, h: base.height };
}
const frameLabel = (vp) => {
  const d = dims(vp), pr = presetOf(vp);
  return `${vp.name}${pr ? ` · ${pr.label}` : ""} · ${d.w}×${d.h}`;
};
function applySizes() {
  for (const p of pairs.values()) {
    for (const f of p.frames.values()) {
      const d = dims(f.vp);
      f.iframe.width = d.w;
      f.iframe.height = d.h;
      f.label.textContent = frameLabel(f.vp);
      paintScreen(f);
      postSafeArea(f);
    }
  }
  layout();
  if (!$("settings").hidden) renderSettings();
}
function toggleRotate(name) {
  rotated.has(name) ? rotated.delete(name) : rotated.add(name);
  save("devframes.rotated", [...rotated]);
  applySizes();
}
let lastPresetVp = null; // what `p` cycles: the viewport whose size you last changed
function setPreset(name, id) {
  lastPresetVp = name;
  chosen[name] = id;
  save("devframes.preset", chosen);
  applySizes();
}
function cyclePreset(vp, dir) {
  const list = vp.presets;
  const i = list.indexOf(presetOf(vp));
  setPreset(vp.name, list[(i + dir + list.length) % list.length].id);
}

/* ── Phone screen cutouts + simulated safe areas ─────────────── */
// Phones (server sets `phone: true`) get a cutout overlay and rounded screen
// corners, and are told their fake safe-area insets by postMessage, since an
// iframe can't fake env(safe-area-inset-*). The message shape is a contract
// with the apps: { source: "devframes", type: "safe-area", top, bottom, left, right }.
const CUTOUTS = {
  island: { label: "Dynamic Island", short: "island", radius: 55, portrait: { top: 59, bottom: 34, left: 0, right: 0 }, landscape: { top: 0, bottom: 21, left: 59, right: 59 } },
  hole: { label: "Hole punch", short: "punch", radius: 40, portrait: { top: 32, bottom: 24, left: 0, right: 0 }, landscape: { top: 0, bottom: 24, left: 32, right: 0 } },
  none: { label: "None", short: "none", radius: null, portrait: { top: 0, bottom: 0, left: 0, right: 0 }, landscape: { top: 0, bottom: 0, left: 0, right: 0 } },
};
const cutoutChoice = load("devframes.cutout", {}); // viewport name -> cutout id (explicit picks only)
const isPhone = (vp) => !!vp.phone || vp.name === "phone";
/** The cutout in force: the user's pick, else the preset's, else the viewport's configured one, else the island. */
function cutoutOf(vp) {
  if (!isPhone(vp)) return "none";
  const ok = (c) => (c in CUTOUTS ? c : null);
  return ok(cutoutChoice[vp.name]) ?? ok(presetOf(vp)?.cutout) ?? ok(vp.cutout) ?? "island";
}
function setCutout(name, id) {
  cutoutChoice[name] = id;
  save("devframes.cutout", cutoutChoice);
  applySizes();
}
function cycleCutout(vp) {
  const ids = Object.keys(CUTOUTS);
  setCutout(vp.name, ids[(ids.indexOf(cutoutOf(vp)) + 1) % ids.length]);
}
function postSafeArea(f) {
  if (!isPhone(f.vp)) return;
  const c = CUTOUTS[cutoutOf(f.vp)];
  const insets = rotated.has(f.vp.name) ? c.landscape : c.portrait;
  try {
    f.iframe.contentWindow?.postMessage({ source: "devframes", type: "safe-area", ...insets }, "*");
  } catch {}
}
/** Size the overlay to the iframe and draw the cutout (scaling happens in layout). */
function paintScreen(f) {
  if (!f.screen) return;
  const d = dims(f.vp), c = cutoutOf(f.vp);
  f.screen.style.width = `${d.w}px`;
  f.screen.style.height = `${d.h}px`;
  f.screen.className = `screen ${c}${rotated.has(f.vp.name) ? " landscape" : ""}`;
  if (f.cutBtn) {
    f.cutBtn.textContent = CUTOUTS[c].short;
    f.cutBtn.title = `Screen cutout: ${CUTOUTS[c].label} (click to change)`;
  }
}

/** What the `p` key cycles: the last viewport you resized, else the first visible one with presets. */
const presetVp = () => {
  const ok = (v) => v?.presets?.length && state.visible.has(v.name);
  const last = state.config.viewports.find((v) => v.name === lastPresetVp);
  return ok(last) ? last : state.config.viewports.find(ok);
};

/* ── Settings modal ──────────────────────────────────────────── */
let settingsReturn = null;
function renderSettings() {
  const body = $("settingsBody");
  const vps = state.config.viewports;
  const keep = body.contains(document.activeElement) ? document.activeElement.dataset.k : null;
  const kids = [el("h3", {}, "Viewports")];
  kids.push(
    el("div", {}, ...vps.map((v) =>
      el("label", {},
        el("input", { type: "checkbox", checked: state.visible.has(v.name), onchange: () => toggleVisible(v.name) }),
        v.name, el("span", { className: "muted" }, `${v.width}×${v.height}`)),
    )),
  );
  for (const v of vps) {
    if (v.presets?.length) {
      kids.push(el("h3", {}, `${v.name} size`));
      const cur = presetOf(v);
      for (const p of v.presets) {
        const input = el("input", { type: "radio", name: `preset-${v.name}`, checked: p === cur, onchange: () => setPreset(v.name, p.id) });
        input.dataset.k = `${v.name}:${p.id}`;
        kids.push(el("label", {}, input, p.label, el("span", { className: "muted" }, `${p.width}×${p.height}`)));
      }
    }
    if (isPhone(v)) {
      kids.push(el("h3", {}, `${v.name} cutout`));
      const cur = cutoutOf(v);
      kids.push(el("div", { className: "seg", role: "group", ariaLabel: `${v.name} screen cutout` },
        ...Object.entries(CUTOUTS).map(([id, c]) => {
          const b = el("button", { type: "button", className: id === cur ? "on" : "", ariaPressed: String(id === cur), onclick: () => setCutout(v.name, id) }, c.label);
          b.dataset.k = `${v.name}:cutout:${id}`;
          return b;
        })));
    }
    if (v.rotatable) {
      kids.push(el("h3", {}, `${v.name} orientation`));
      const seg = el("div", { className: "seg", role: "group", ariaLabel: `${v.name} orientation` },
        ...[["Portrait", false], ["Landscape", true]].map(([t, r]) => {
          const b = el("button", { type: "button", className: rotated.has(v.name) === r ? "on" : "", ariaPressed: String(rotated.has(v.name) === r),
            onclick: () => rotated.has(v.name) !== r && toggleRotate(v.name) }, t);
          b.dataset.k = `${v.name}:${t}`;
          return b;
        }));
      kids.push(seg);
    }
  }
  kids.push(el("p", { className: "hint" }, el("kbd", {}, "p"), " cycle size  ·  ", el("kbd", {}, "Shift+P"), " back  ·  ", el("kbd", {}, ","), " settings  ·  ", el("kbd", {}, "Esc"), " close"));
  body.replaceChildren(...kids);
  if (keep) body.querySelector(`[data-k="${CSS.escape(keep)}"]`)?.focus();
}
function openSettings() {
  settingsReturn = document.activeElement;
  renderSettings();
  $("settings").hidden = false;
  ($("settingsBody").querySelector("input, button") ?? $("settingsClose")).focus();
}
function closeSettings() {
  $("settings").hidden = true;
  settingsReturn?.focus?.();
}
/** Esc closes; Tab wraps inside the dialog. */
function settingsKeys(e) {
  if (e.key === "Escape") return e.preventDefault(), closeSettings();
  if (e.key !== "Tab") return;
  const f = [...$("settings").querySelectorAll("input, button")];
  const first = f[0], last = f.at(-1);
  if (!$("settings").contains(document.activeElement)) (e.preventDefault(), first.focus());
  else if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last.focus());
  else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus());
}

/* ── Hash (active session + view mode) ───────────────────────── */

function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  return { s: h.get("s"), v: h.get("v") };
}
function writeHash() {
  const h = new URLSearchParams();
  if (state.active) h.set("s", state.active);
  const all = state.config.viewports.map((v) => v.name);
  const vis = all.filter((n) => state.visible.has(n));
  h.set("v", vis.length === all.length ? "all" : vis.join(","));
  history.replaceState(null, "", `#${h}`);
}

/* ── Formatting ──────────────────────────────────────────────── */

function age(ms) {
  if (!ms) return "";
  const s = (Date.now() - ms) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}
function bytes(n) {
  if (!n) return "0 MB";
  return n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`;
}
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) e.append(k);
  return e;
};
const svg = (d) => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("width", "15");
  s.setAttribute("height", "15");
  s.innerHTML = `<path d="${d}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  return s;
};
const ICON = {
  play: "M7 5l12 7-12 7z",
  stop: "M7 7h10v10H7z",
  pin: "M12 17v5M8 3h8l-1 6 3 3v2H6v-2l3-3z",
};

/* ── Sidebar ─────────────────────────────────────────────────── */

function renderSidebar() {
  const list = $("sessions");
  list.replaceChildren(
    ...state.sessions.map((s) => {
      const status = state.pending.has(s.id) && s.status === "stopped" ? "starting" : s.status;
      const running = status === "running" || status === "starting";
      const meta = [s.branch, age(s.committedAt)].filter(Boolean).join(" · ");
      const row = el(
        "li",
        {
          className: `row${s.id === state.active ? " active" : ""}`,
          title: `${s.path}\n${s.subject ?? ""}`,
          onclick: () => activate(s.id),
        },
        el("span", { className: `dot ${status}`, title: status }),
        el(
          "div",
          { className: "row-main" },
          el("div", { className: "row-title" }, s.name),
          el(
            "div",
            { className: "row-meta" },
            meta,
            s.dirty
              ? el(
                  "span",
                  {
                    className: "dirty",
                    title: "Show what changed",
                    onclick: (e) => (e.stopPropagation(), activate(s.id), closePanel(), openChanges(s.id)),
                  },
                  ` · ${s.dirty} changed`,
                )
              : null,
            s.port ? ` · :${s.port}` : null,
          ),
        ),
        el(
          "div",
          { className: "row-actions" },
          el(
            "button",
            {
              className: `icon-btn${s.pinned ? " on" : ""}`,
              title: s.pinned ? "Unpin (allow idle stop / eviction)" : "Pin (never idle-stopped or evicted)",
              "aria-label": s.pinned ? "Unpin" : "Pin",
              onclick: (e) => (e.stopPropagation(), pin(s.id, !s.pinned)),
            },
            svg(ICON.pin),
          ),
          el(
            "button",
            {
              className: "icon-btn",
              title: running ? "Stop" : "Start",
              "aria-label": running ? `Stop ${s.name}` : `Start ${s.name}`,
              onclick: (e) => (e.stopPropagation(), running ? stop(s.id) : start(s.id)),
            },
            svg(running ? ICON.stop : ICON.play),
          ),
        ),
        state.config?.profiles?.length
          ? el(
              "div",
              { className: "profiles", title: "Env profile; switching restarts this session" },
              ...(state.config?.profiles ?? []).map((name) =>
                el(
                  "button",
                  {
                    className: `badge${name === s.profile ? " on" : ""}`,
                    "aria-pressed": String(name === s.profile),
                    title: state.config.profileNeeds?.[name]?.length ? `${name}: starts ${state.config.profileNeeds[name].join(", ")} first if needed` : name,
                    onclick: (e) => (e.stopPropagation(), name !== s.profile && setProfile(s.id, name)),
                  },
                  name,
                ),
              ),
            )
          : null,
        s.badges.length
          ? el(
              "div",
              { className: "badges" },
              ...s.badges.map((b) =>
                el(
                  "button",
                  {
                    className: "badge",
                    title: b.fix ? `Click to ${b.fix === "install" ? "install this worktree's own dependencies" : "run the setup command"}` : "",
                    disabled: !b.fix || s.status === "fixing",
                    onclick: (e) => (e.stopPropagation(), fixBadge(s.id, b.label)),
                  },
                  s.fixing === b.label ? `${b.label}…` : b.label,
                ),
              ),
            )
          : null,
        state.errors.get(s.id) || s.error ? el("div", { className: "err" }, state.errors.get(s.id) || s.error) : null,
      );
      return row;
    }),
  );

  const running = state.sessions.filter((s) => s.status === "running");
  const mem = running.reduce((a, s) => a + (s.rss ?? 0), 0);
  $("summary").textContent = `${running.length}/${state.config.maxRunning} running${mem ? ` · ~${bytes(mem)}` : ""}`;
  $("stopAll").disabled = running.length === 0;
}

function renderLinks() {
  $("links").replaceChildren(
    ...(state.config.links ?? []).map((l) =>
      el("li", {}, el("a", { href: l.url, target: "_blank", rel: "noreferrer", title: l.url }, `↗ ${l.name}`)),
    ),
  );
}

/* ── Toolbar ─────────────────────────────────────────────────── */

const QUICK_INLINE_MAX = 4; // more routes than this collapse into the dropdown

function renderToolbar() {
  const vps = state.config.viewports;
  $("viewModes").replaceChildren(
    ...vps.map((v) =>
      el(
        "button",
        {
          type: "button",
          className: state.visible.has(v.name) ? "on" : "",
          "aria-pressed": String(state.visible.has(v.name)),
          title: `Toggle ${v.name}`,
          onclick: () => toggleVisible(v.name),
        },
        v.name,
      ),
    ),
  );
  const routes = state.config.routes;
  const inline = routes.length > 0 && routes.length <= QUICK_INLINE_MAX;
  $("quick").hidden = !inline;
  $("quick").replaceChildren(...(inline ? routes.map((r) => el("button", { type: "button", onclick: () => navigate(r) }, r)) : []));
  $("quickBtn").hidden = !routes.length;
  const s = activeSession();
  $("tbInfo").replaceChildren(...(s ? [el("strong", {}, s.name), s.branch && s.branch !== s.name ? ` · ${s.branch}` : ""] : []));
  $("openTab").href = s?.url ? s.url + (pairs.get(s.id)?.path ?? state.config.startPath) : "#";
}

/* Route menu: filters config routes as you type; Enter goes to the highlighted
   route, or to whatever path you typed. */
const menu = { items: [], hi: -1 };
function showMenu(filter) {
  const q = (filter ?? "").trim().toLowerCase();
  const typed = filter?.trim();
  const routes = state.config.routes.filter((r) => r.toLowerCase().includes(q));
  menu.items = routes;
  menu.hi = -1; // Enter goes to what you typed unless you arrowed onto a route
  const rows = routes.map((r, i) => el("li", { role: "option", className: i === menu.hi ? "hi" : "", onmousedown: (e) => (e.preventDefault(), pickRoute(r)) }, r));
  if (typed && !state.config.routes.includes(typed))
    rows.push(el("li", { className: "go", onmousedown: (e) => (e.preventDefault(), pickRoute(typed)) }, `Go to ${typed.startsWith("/") ? typed : `/${typed}`}`));
  $("routeMenu").replaceChildren(...rows);
  setMenuOpen(rows.length > 0);
}
function setMenuOpen(open) {
  $("routeMenu").hidden = !open;
  $("path").setAttribute("aria-expanded", String(open));
}
function pickRoute(r) {
  setMenuOpen(false);
  navigate(r);
}
function moveHi(dir) {
  if (!menu.items.length) return;
  menu.hi = (menu.hi + dir + menu.items.length) % menu.items.length;
  [...$("routeMenu").children].forEach((li, i) => li.classList.toggle("hi", i === menu.hi));
}

/* ── Frames ──────────────────────────────────────────────────── */

const activeSession = () => state.sessions.find((s) => s.id === state.active);

function ensurePair(s) {
  let p = pairs.get(s.id);
  if (p && p.url !== s.url) {
    p.el.remove();
    pairs.delete(s.id);
    p = null;
  }
  if (!p) {
    p = { el: el("div", { className: "pair" }), url: s.url, frames: new Map(), path: state.config.startPath };
    $("stage").append(p.el);
    pairs.set(s.id, p);
  }
  // Mount visible viewports, drop hidden ones (memory: "phone only" really is lighter).
  for (const vp of state.config.viewports) {
    const want = state.visible.has(vp.name);
    const have = p.frames.get(vp.name);
    if (want && !have) {
      const iframe = el("iframe", { src: s.url + p.path, title: `${s.name} — ${vp.name}` });
      const d = dims(vp);
      iframe.width = d.w;
      iframe.height = d.h;
      const phone = isPhone(vp);
      const screen = phone ? el("div", { className: "screen", ariaHidden: "true" }, el("div", { className: "cutout" })) : null;
      const box = el("div", { className: `frame-box ${vp.name}${phone ? " phone" : ""}` }, iframe, screen);
      const label = el("span", {}, frameLabel(vp));
      const cyc = vp.presets?.length > 1
        ? el("button", { className: "rotate-btn", title: "Next device size (p)", ariaLabel: `Next ${vp.name} size`, onclick: () => cyclePreset(vp, 1) }, "⇄")
        : null;
      const rotate = vp.rotatable
        ? el("button", { className: "rotate-btn", title: "Rotate", "aria-label": `Rotate ${vp.name}`, onclick: () => toggleRotate(vp.name) }, "↻")
        : null;
      const cutBtn = phone
        ? el("button", { className: "rotate-btn", ariaLabel: `Change ${vp.name} screen cutout`, onclick: () => cycleCutout(vp) })
        : null;
      const wrap = el("div", { className: "frame" }, el("div", { className: "frame-label" }, label, cyc, cutBtn, rotate), box);
      wrap.dataset.vp = vp.name;
      // keep config order
      const after = [...p.el.children].find(
        (c) => state.config.viewports.findIndex((v) => v.name === c.dataset.vp) > state.config.viewports.indexOf(vp),
      );
      p.el.insertBefore(wrap, after ?? null);
      const f = { wrap, box, iframe, vp, label, screen, cutBtn };
      p.frames.set(vp.name, f);
      paintScreen(f);
      iframe.addEventListener("load", () => postSafeArea(f));
    } else if (!want && have) {
      have.wrap.remove();
      p.frames.delete(vp.name);
    }
  }
  return p;
}

function syncFrames() {
  for (const s of state.sessions) {
    if (s.status === "running" && s.url) ensurePair(s);
  }
  for (const [id, p] of pairs) {
    const s = state.sessions.find((x) => x.id === id);
    if (!s || s.status !== "running") {
      p.el.remove();
      pairs.delete(id);
    }
  }
  for (const [id, p] of pairs) p.el.hidden = id !== state.active;
  const s = activeSession();
  const empty = $("empty");
  if (!s) empty.textContent = "Pick a session on the left, or press [ / ].";
  else if (s.status === "running") empty.textContent = "";
  else if (s.status === "starting" || state.pending.has(s.id)) empty.textContent = `Starting ${s.name}…`;
  else if (s.status === "fixing") empty.textContent = `Fixing ${s.name}…`;
  else empty.textContent = `${s.name} is stopped — press ▶ to start it.`;
  empty.hidden = !empty.textContent;
  layout();
}

function layout() {
  const stage = $("stage");
  const W = stage.clientWidth - 32;
  const H = stage.clientHeight - 32 - 20; // padding + label
  const vps = state.config.viewports.filter((v) => state.visible.has(v.name));
  if (!vps.length) return;
  const border = (vp) => (isPhone(vp) ? 16 : 2);
  const totalW = vps.reduce((a, v) => a + dims(v).w + border(v), 0) + 24 * (vps.length - 1);
  const maxH = Math.max(...vps.map((v) => dims(v).h + border(v)));
  const scale = Math.min(1, W / totalW, H / maxH);
  for (const p of pairs.values()) {
    for (const f of p.frames.values()) {
      const d = dims(f.vp);
      f.box.style.width = `${d.w * scale + border(f.vp)}px`;
      f.box.style.height = `${d.h * scale + border(f.vp)}px`;
      f.iframe.style.transform = `scale(${scale})`;
      if (f.screen) {
        f.screen.style.transform = `scale(${scale})`;
        const r = CUTOUTS[cutoutOf(f.vp)].radius;
        f.box.style.borderRadius = r ? `${r * scale + 8}px` : "";
      }
    }
  }
}

/* ── Actions ─────────────────────────────────────────────────── */

async function refresh() {
  try {
    const { sessions } = await api("GET", "/api/sessions");
    state.sessions = sessions;
    if (state.active && !sessions.some((s) => s.id === state.active)) state.active = null;
  } catch (err) {
    console.warn(err);
  }
  renderSidebar();
  renderToolbar();
  syncFrames();
}

async function start(id) {
  state.pending.add(id);
  state.errors.delete(id);
  renderSidebar();
  syncFrames();
  try {
    await api("POST", `/api/start?id=${encodeURIComponent(id)}`);
  } catch (err) {
    state.errors.set(id, err.message);
  } finally {
    state.pending.delete(id);
    await refresh();
  }
}

async function stop(id) {
  await api("POST", `/api/stop?id=${encodeURIComponent(id)}`).catch(() => {});
  await refresh();
}

async function setProfile(id, name) {
  await api("POST", `/api/profile?id=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`).catch((err) => state.errors.set(id, err.message));
  await refresh();
}

async function pin(id, on) {
  await api("POST", `/api/pin?id=${encodeURIComponent(id)}&on=${on ? 1 : 0}`).catch(() => {});
  await refresh();
}

async function fixBadge(id, label) {
  const p = api("POST", `/api/fix?id=${encodeURIComponent(id)}&badge=${encodeURIComponent(label)}`);
  setTimeout(refresh, 300);
  await p.catch((err) => state.errors.set(id, err.message));
  await refresh();
}

function activate(id) {
  state.active = id;
  writeHash();
  changesFollow(id);
  const s = activeSession();
  const p = pairs.get(id);
  $("path").value = p?.path ?? state.config.startPath;
  if (s && s.status !== "running" && s.status !== "fixing" && !state.pending.has(id)) start(id);
  else ping();
  renderSidebar();
  renderToolbar();
  syncFrames();
}

function navigate(path) {
  if (!path.startsWith("/")) path = `/${path}`;
  $("path").value = path;
  const s = activeSession();
  const p = pairs.get(state.active);
  if (!s?.url || !p) return;
  p.path = path;
  for (const f of p.frames.values()) f.iframe.src = s.url + path;
  renderToolbar();
}

function toggleVisible(name) {
  const set = new Set(state.visible);
  if (!set.delete(name)) set.add(name);
  if (!set.size) return; // at least one viewport stays on
  setVisible(set);
}

function setVisible(set) {
  state.visible = set;
  writeHash();
  renderToolbar();
  syncFrames();
}

function ping() {
  if (state.active) api("POST", `/api/ping?id=${encodeURIComponent(state.active)}`).catch(() => {});
}

function cycle(dir) {
  const running = state.sessions.filter((s) => s.status === "running" || pairs.has(s.id));
  const ring = running.length >= 2 ? running : state.sessions;
  if (!ring.length) return;
  const i = ring.findIndex((s) => s.id === state.active);
  activate(ring[(i + dir + ring.length) % ring.length].id);
}

/* ── Combine ─────────────────────────────────────────────────── */

const combine = { branches: [], selected: new Set(), building: false, result: null, ready: false };
const picked = () => combine.branches.filter((b) => combine.selected.has(b));

function renderCombine() {
  $("combineList").replaceChildren(
    ...combine.branches.map((b) =>
      el(
        "li",
        {},
        el(
          "label",
          { title: b },
          el("input", {
            type: "checkbox",
            checked: combine.selected.has(b),
            onchange: (e) => (e.target.checked ? combine.selected.add(b) : combine.selected.delete(b)),
          }),
          b,
        ),
      ),
    ),
  );
  $("combineBuild").disabled = combine.building || !picked().length;
  $("combineRebuild").disabled = combine.building || !combine.selected.size;
  const r = combine.result;
  const rows = [];
  if (combine.building) rows.push(el("div", {}, "Building…"));
  else if (r?.error) rows.push(el("div", { className: "err" }, r.error));
  else if (r) {
    rows.push(el("div", {}, `Built ${new Date(r.at).toLocaleTimeString()}`));
    for (const b of r.merged) rows.push(el("div", {}, `merged: ${b}`));
    for (const k of r.skipped)
      rows.push(el("div", { className: "skip" }, `skipped: ${k.branch} (${k.files.length ? `conflicts in ${k.files.join(", ")}` : k.error})`));
    if (r.startError) rows.push(el("div", { className: "err" }, r.startError));
  }
  $("combineResult").replaceChildren(...rows);
}

async function loadCombine() {
  try {
    const d = await api("GET", "/api/combine");
    combine.branches = d.branches;
    combine.result = d.result;
    combine.building = d.building;
    if (!combine.ready) combine.selected = new Set(d.selected);
    combine.ready = true;
  } catch (err) {
    console.warn(err);
  }
  renderCombine();
}

async function buildCombine(path) {
  combine.building = true;
  renderCombine();
  try {
    await api("POST", path);
  } catch (err) {
    combine.result = { error: err.message, at: Date.now() };
  }
  const id = "_combined";
  await loadCombine();
  await refresh();
  if (state.sessions.some((s) => s.id === id)) activate(id);
}

/* ── Boot ────────────────────────────────────────────────────── */

async function boot() {
  state.config = await api("GET", "/api/config");
  $("repo").textContent = state.config.root;
  const h = readHash();
  const names = state.config.viewports.map((v) => v.name);
  state.visible = new Set(!h.v || h.v === "all" ? names : h.v.split(",").filter((n) => names.includes(n)));
  if (!state.visible.size) state.visible = new Set(names);
  $("path").value = state.config.startPath;
  renderLinks();
  await refresh();
  await loadCombine();
  $("combineBuild").onclick = () => buildCombine(`/api/combine?branches=${encodeURIComponent(picked().join(","))}`);
  $("combineRebuild").onclick = () => buildCombine("/api/rebuild");
  if (h.s && state.sessions.some((s) => s.id === h.s)) activate(h.s);

  initChanges(() => state.active);
  initServices(state.config);
  $("pathForm").onsubmit = (e) => {
    e.preventDefault();
    const hi = menu.items[menu.hi];
    setMenuOpen(false);
    navigate(hi ?? ($("path").value.trim() || "/"));
    $("path").blur();
  };
  $("path").oninput = (e) => showMenu(e.target.value);
  $("path").onfocus = (e) => e.target.select();
  $("path").onblur = () => {
    setMenuOpen(false);
    $("path").value = pairs.get(state.active)?.path ?? $("path").value;
  };
  $("path").onkeydown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if ($("routeMenu").hidden) showMenu("");
      else moveHi(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Escape") {
      setMenuOpen(false);
      $("path").blur();
    }
  };
  $("quickBtn").onmousedown = (e) => e.preventDefault();
  $("quickBtn").onclick = () => {
    if (!$("routeMenu").hidden) return setMenuOpen(false);
    $("path").focus();
    showMenu("");
  };
  new ResizeObserver(() => {
    document.documentElement.style.setProperty("--toolbar-h", `${$("toolbar").offsetHeight}px`);
  }).observe($("toolbar"));
  $("reload").onclick = () => {
    const p = pairs.get(state.active);
    if (p) for (const f of p.frames.values()) f.iframe.src = f.iframe.src;
  };
  $("stopAll").onclick = async () => {
    await api("POST", "/api/stopAll").catch(() => {});
    await refresh();
  };
  $("collapse").onclick = () => {
    $("app").classList.toggle("collapsed");
    try {
      localStorage.setItem("devframes.collapsed", $("app").classList.contains("collapsed") ? "1" : "0");
    } catch {}
    requestAnimationFrame(layout);
  };
  try {
    if (localStorage.getItem("devframes.collapsed") === "1") $("app").classList.add("collapsed");
  } catch {}
  $("settingsBtn").onclick = openSettings;
  $("settingsClose").onclick = closeSettings;
  $("settings").onmousedown = (e) => e.target === $("settings") && closeSettings();
  addEventListener("keydown", (e) => {
    if (!$("settings").hidden) return settingsKeys(e);
    if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "[") cycle(-1);
    if (e.key === "]") cycle(1);
    if (e.key === ",") openSettings();
    if (e.key === "p" || e.key === "P") {
      const vp = presetVp();
      if (vp) cyclePreset(vp, e.shiftKey ? -1 : 1);
    }
  });
  addEventListener("resize", layout);
  new ResizeObserver(layout).observe($("stage"));
  setInterval(refresh, 2500);
  setInterval(ping, 60_000);
}

boot();
