<div align="center">

# devframes

**Every git worktree's dev server, live, side by side, in one browser tab.**

Phone, tablet and desktop previews of all your branches at once. Built for running
several coding sessions in parallel (one AI agent or teammate per worktree) and
flipping between their in-progress UIs instantly.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

</div>

---

## Why

Worktrees make it easy to work on five branches at once. Looking at five branches
at once is still a mess: five terminals, five dev servers, five ports, five browser
tabs that forget where you were. devframes turns that into one sidebar and one view.

## Features

- **Every worktree in one sidebar.** Branch, uncommitted-file count, last-commit age
  and status, discovered from `git worktree list`.
- **One-click dev servers.** ▶ / ■ start and stop each worktree's server on its own
  port. 📌 pins a session so it never idles out.
- **Instant switching.** Running sessions keep their frames mounted, so switching
  keeps each session's route, scroll position and open dialogs. `[` and `]` cycle.
- **Real device sizes.** Toggle phone, desktop and tablet (rotatable) in any
  combination, at least one always on.
- **Device presets and settings.** The tablet frame cycles through iPad mini, iPad, Air and Pro
  sizes, and the phone through iPhone 16 Pro / Pro Max / 16e / SE, Pixel 9 and Galaxy S24
  (`p` / Shift+P cycles the frame you last resized, or the ⇄ button on the frame label); the
  gear (or `,`) opens a quick settings modal. Sizes come from the `presets` config key; choices
  persist in localStorage.
- **Phone cutouts and safe areas.** Phone frames draw a Dynamic Island (default), hole punch or
  nothing over the page, with rounded screen corners; pick it in settings or with the button on
  the frame label. A preset brings its own cutout until you choose one. Since an iframe can't fake
  `env(safe-area-inset-*)`, devframes posts the simulated insets to the page on every load and
  whenever the cutout, size or rotation changes:
  `{ source: "devframes", type: "safe-area", top, bottom, left, right }` (CSS px; island
  portrait is 59/34/0/0). Listen for it and set your own CSS variables.
- **Search and quick nav.** A toolbar box filters your `routes` or takes any path
  (Enter navigates); routes show as buttons, or a dropdown when there are many.
- **Combine branches.** Tick unmerged branches and preview them merged together on
  top of `origin/main`, without touching main or any other worktree.
- **Changes panel.** What each worktree has that main doesn't, and what main has
  that it's missing.
- **Resource-aware.** At most N sessions run at once (LRU eviction, pins exempt),
  and idle ones stop after 15 minutes.
- **Self-healing setup.** Shares `node_modules` (or anything else) from the main
  checkout via symlinks, and offers a one-click reinstall when a worktree's lockfile
  drifts.
- **Services.** Your API, worker and broker in the sidebar: what's up, on which port,
  which process and directory it runs from, start/stop/restart in dependency order,
  and its log. Already running elsewhere? It's adopted, not fought over. Serves an
  OpenAPI spec? Its API docs (Swagger UI, with working "Try it out") open in the panel.
- **Broker panel.** For a Redis broker: queue depths (and what's waiting in them),
  kombu exchange → queue routing, pub/sub channels, and a live feed of published
  messages or every command.
- **Zero dependencies.** A small Node CLI plus a plain HTML/JS UI.

## Quick start

```bash
git clone https://github.com/lichfiet/devframes.git
cd devframes && npm link        # puts `devframes` on your PATH

cd ~/code/your-app
devframes init                  # writes devframes.config.mjs
devframes                       # opens http://localhost:5180
```

Most Node apps work with no config at all: devframes reads `package.json` to pick the
dev command. `devframes init` writes it into the config and tells you what it found.
For anything else, set `command`.

**Works with:** Vite, Next.js, Astro, SvelteKit, Remix, Nuxt and Create React App,
plus any package with a `dev` (or `start`) script. npm, pnpm, yarn and bun are picked
from the lockfile. Non-Node servers (Django, Rails, a static server) work by setting
`command`, see below.

## Commands

| Command | What it does |
| --- | --- |
| `devframes` | Start the UI on `http://localhost:5180` |
| `devframes init` | Write a starter `devframes.config.mjs` in the current repo |
| `devframes status` | Show what's running |
| `devframes stop` | Stop the UI and every dev server it started |

The URL hash remembers the active session and selected viewports, so a refresh lands where
you were.

## Combine: preview unmerged branches together

The sidebar's **Combine** section lists local branches that aren't merged into
the base branch (the remote's HEAD, usually `origin/main`; see `baseRef`). Tick some and press **Build preview**:

1. devframes keeps a dedicated worktree at `<repo>/.devframes/combined` on a local
   `devframes/combined` branch (change both with `combine.worktreeDir` and
   `combine.branch`). `.devframes/` goes into `.git/info/exclude`, so it never shows
   up in `git status`.
2. It fetches `origin` and resets **that worktree only** to the base ref.
3. It merges each ticked branch. A branch that conflicts is aborted and listed as
   skipped, with its conflicting files.
4. The combined session starts like any other.

**Rebuild** repeats it with the saved selection. Nothing is ever pushed, and the
reset refuses to run anywhere except the combined worktree.

## Configuration

`devframes.config.mjs` in your repo root. Every key is optional and merges over the
defaults in [`src/config.mjs`](src/config.mjs), which is the full commented reference.

```js
export default {
  uiPort: 5180,                                   // the devframes UI
  command: "npx vite --port {port} --strictPort", // default: detected from package.json
                                                  // {port} {root} {mainRoot} {cacheDir} {name}
  mainCommand: null,                              // main checkout's command (defaults to command)
  mainPort: null,                                 // fixed port for main (null = allocate)
  ports: [5175, 5224],                            // session port range
  env: { VITE_SOME_FLAG: "true" },                // extra env for every dev server
  profiles: { fixtures: { env: { API: "off" } }, live: { env: { API: "local" } } },
  defaultProfile: "fixtures",                     // see "Env profiles"
  readyPath: "/",                                 // polled; any status below 500 counts as up
  readyCheck: "http",                             // "tcp" = just wait for the port to accept connections
  baseRef: "origin/main",                         // Changes + Combine base; default: the remote's HEAD
  combine: { worktreeDir: ".devframes/combined", branch: "devframes/combined" },
  viewports: [
    { name: "phone", width: 390, height: 844 },     // "phone" (or cutout: true) = phone frame,
                                                    // built-in phone presets unless it has `presets`
    { name: "desktop", width: 1440, height: 900 },
    { name: "tablet", width: 820, height: 1180, rotatable: true },
    // { name: "android", width: 412, height: 923, cutout: "hole" }, // default cutout: island | hole | none
  ],
  routes: ["/", "/settings"],                     // quick-route buttons
  startPath: "/",
  worktree: {
    // Symlinked from the main checkout when a worktree lacks its own. The badge's
    // one-click fix removes the link and runs install or setup.
    // Default: node_modules, only when a package.json exists.
    link: [{ path: "node_modules", badge: "deps differ", when: "lockfileDiffers", fix: "install" }],
    exclude: true,                                // keep links out of git status
  },
  setupCommand: null,                             // e.g. "npm run build:content"
  installCommand: null,                           // null = detect from the lockfile
  idleTimeoutMs: 15 * 60_000,
  maxRunning: 4,
};
```

Non-Node projects set `command` and nothing else:

```js
command: "python manage.py runserver {port}"      // Django
command: "bin/rails s -p {port}"                  // Rails
command: "python3 -m http.server {port}"          // static files
command: "npx serve -l {port}"                    // static files, Node
```

Linked paths go into the repo's shared `.git/info/exclude`, which is never
committed, so they never show up as untracked files in any worktree.

## Env profiles

Some things you mock in dev, some you need live. Define named env sets and
each session gets a switch in the sidebar:

```js
profiles: { fixtures: { env: { VITE_DEV_API: "fixtures" } }, live: { env: { VITE_DEV_API: "local" } } },
defaultProfile: "fixtures",
```

The chosen profile's `env` is merged over the base `env` (placeholders work).
Clicking a profile restarts that session's dev server with it; the choice is
saved per session in the devframes state and survives restarts.

A profile can also list the services it needs (next section):
`live: { env: { … }, needs: ["api"] }` starts `api`, and whatever `api` depends
on, before the session's dev server.

## Services

The processes your previews talk to: an API, a worker, a broker. List them and
the sidebar gets a **Services** section with a status dot, port, owning process
and directory, a start/stop button, and **Start all**. Click one for its details
and a live log.

```js
services: [
  { id: "redis", name: "Redis", port: 6379, readyCheck: "tcp",
    command: "docker start -a my-redis" },
  { id: "api", name: "API", cwd: "{mainRoot}/../api", port: 8000, readyPath: "/health",
    dependsOn: ["redis"], env: { BROKER_URL: "redis://localhost:6379/0" },
    command: "uvicorn app.main:app --reload --port {port}" },
  { id: "worker", cwd: "{mainRoot}/../api", dependsOn: ["redis", "api"],
    match: "app.worker", readyLog: "Connected to redis",
    command: "python -m app.worker" },
],
```

| Key | Meaning |
| --- | --- |
| `id`, `name` | Identity and label. |
| `command`, `cwd`, `env` | How to run it. `cwd` is relative to the repo root; `{root}` `{mainRoot}` `{port}` work in all three. |
| `port` | Where it listens. Leave it out for workers. |
| `readyCheck` | `"http"` (`readyPath` answers below 500; the default with a port), `"tcp"`, `"log"` (the log matches `readyLog`, a regex; the default with `readyLog`) or `"none"`. |
| `dependsOn` | Started first. Cycles and unknown ids are config errors. |
| `match` | For a service with no port: a command-line substring that finds an already-running copy. |
| `url` | What ↗ opens (default `http://localhost:<port>`). |
| `openapi` | Path of its OpenAPI spec (default `/openapi.json`, FastAPI's); `false` turns the docs tab off. |

A service that's already up when devframes looks (its port answers, or `match`
finds it) is **adopted**: shown as running with its process and directory, and
never stopped by devframes. Services devframes started stop when it exits. Logs
go to `$TMPDIR/devframes/<repo>/service-<id>.log`.

**API docs.** When a running http service answers its `openapi` path with a spec,
its panel gets an **API docs** tab: Swagger UI rendered by devframes (from the
jsDelivr CDN, like FastAPI's own `/docs`). The spec and "Try it out" requests go
through `/svc/<id>/…`, a proxy to the service's port that drops `X-Frame-Options`
and `Content-Security-Policy`, so APIs that refuse to be framed still show up.

## Broker

```js
broker: { type: "redis", url: "redis://localhost:6379/0" },
```

adds a **Broker** row under Services. Its panel has three tabs:

- **Queues:** every list and stream key with its depth, flashing `+n`/`-n` as it
  changes. Click one to peek at the next 20 messages (oldest first), with kombu's
  envelope unwrapped to the JSON body. Also kombu's exchange → queue **routing**
  table and its unacked count, when present.
- **Pub/Sub:** channels with subscriber counts.
- **Live:** *Messages* streams everything published on any channel (`PSUBSCRIBE *`);
  *Commands* streams every command any client sends (`MONITOR`), so you can watch a
  producer `LPUSH` and a consumer `BRPOP`. Consumer polling is hidden by default,
  and so is the panel's own polling. MONITOR costs Redis some throughput: it's for
  dev brokers.

## How it works

- **Discovery:** `git worktree list --porcelain`. The UI polls `/api/sessions`.
- **Sessions:** each dev server runs as its own process group on its own port, and
  counts as running once `readyPath` answers. The session manager handles idle
  timeouts, the LRU cap and pins.
- **State:** kept in `$TMPDIR/devframes-<hash>.json`, so `devframes stop` can always
  find and clean up everything it started.

It's also usable as a library:

```js
import { createDevframes, listWorktrees, SessionManager, ServiceManager, Broker } from "devframes";
```

## Development

```bash
npm test        # node --test, no extra tooling
npm start       # run the CLI from source
```

## Roadmap

- Follow the active terminal tab, so the viewer switches to whichever session
  you're talking to.
- Publish to npm.

## License

[MIT](LICENSE) © Trevor Lichfield
