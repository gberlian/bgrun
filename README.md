<div align="center">

<img src="./image.png" alt="bgrun" width="600" />

**Production-ready process manager with dashboard and programmatic API, designed for running your containers, services, and AI agents.**

[![npm](https://img.shields.io/npm/v/bgrun?color=F7A41D&label=npm&logo=npm)](https://www.npmjs.com/package/bgrun)
[![CI](https://github.com/Mements/bgr/actions/workflows/ci.yml/badge.svg)](https://github.com/Mements/bgr/actions/workflows/ci.yml)
[![bun](https://img.shields.io/badge/runtime-bun-F7A41D?logo=bun)](https://bun.sh/)
[![license](https://img.shields.io/npm/l/bgrun)](./LICENSE)

Start, stop, restart, and monitor any process — from dev servers to Docker containers.
Zero config. One command. Beautiful dashboard included.

```bash
bunx bgrun --help
```

</div>

---

## Why bgrun?

| Feature | PM2 | bgrun |
|---------|-----|-------|
| Runtime | Node.js | Bun (5× faster startup) |
| Install | `npm i -g pm2` (50+ deps) | `bun i -g bgrun` (minimal deps) |
| Config format | JSON / JS / YAML | TOML (or none at all) |
| Dashboard | `pm2 monit` (TUI) | `bgrun --dashboard` (full web UI) |
| Language support | Any | Any |
| Docker-aware | ❌ | ✅ detects container status |
| Port management | Manual | Auto-detect & cleanup |
| File watching | Built-in | Built-in |
| Programmatic API | ✅ | ✅ (first-class TypeScript) |
| Process persistence | ✅ | ✅ (SQLite) |

> **Note:** Prefer `bunx bgrun`. Bare `bgrun` only works if you installed it globally or already have a matching shim on `PATH`.

---

## Quick Start

```bash
# Run without a global install
bunx bgrun --help

# Skip automatic .config.toml loading for one-off commands
bunx bgrun --no-config -- bun run script.ts

# Start a process
bunx bgrun --name my-api --directory ./my-project --command "bun run server.ts"

# Start a managed process with an auto-generated date name
bunx bgrun -- bun run server.ts

# Run in the current terminal with config env loaded
bunx bgrun inline -- bun run dev

# Export config env into your current shell
Invoke-Expression (bunx bgrun envit)

# List all processes
bunx bgrun

# Open the web dashboard
bunx bgrun --dashboard
```

That's it. bgrun tracks the PID, captures stdout/stderr, detects the port, and survives terminal close.

---

## 📊 Web Dashboard


Launch with `bunx bgrun --dashboard` and open `http://localhost:3001`. Processes are auto-grouped by working directory.

**Expose with Caddy** for remote access:

```
bgrun.yourdomain.com {
    reverse_proxy localhost:3001
}
```

Features:
- Real-time process status via SSE (no polling)
- Start, stop, restart, and delete processes from the UI
- Live stdout/stderr log viewer with search and virtual scrolling
- Memory, PID, port, runtime, and guard restarts at a glance
- Guard toggle per-process (auto-restart on crash)
- Keyboard shortcuts — `↑/↓` or `j/k` navigate, `Enter` open, `R` restart, `S` stop, `G` guard, `D` delete, `N` new, `?` help
- Search with debounce, result count badge, and persistence across SSE updates
- Auto-calibrated virtual scroll for large log files (10K+ lines)
- Dark / light theme toggle
- Responsive mobile layout with cards view
- Collapsible directory groups
- Right-click context menu on process rows

---

## Table of Contents

- [Core Commands](#core-commands)
- [Dashboard](#dashboard)
- [File Watching](#file-watching)
- [Port Handling](#port-handling)
- [Docker Integration](#docker-integration)
- [Caddy Reverse Proxy](#caddy-reverse-proxy)
- [TOML Configuration](#toml-configuration)
- [Programmatic API](#programmatic-api)
- [Process Dependencies](#process-dependencies)
- [Log Rotation](#log-rotation)
- [Guard (Auto-Restart)](#guard-auto-restart)
- [Start at boot](#start-at-boot)
- [Remote machines](#remote-machines)
- [Migrating from PM2](#migrating-from-pm2)
- [Edge Cases & Behaviors](#edge-cases--behaviors)
- [Full CLI Reference](#full-cli-reference)

---

## Core Commands

### Starting a process

```bash
bgrun --name my-api \
    --directory ~/projects/my-api \
    --command "bun run server.ts"
```

Anonymous managed start:

```bash
bgrun -- bun run server.ts
```

Without `--`, bgrun starts the words only when the first one is a program and not a word such as `stop`, `logs` or `status`. A typo such as `bgrun bot status` starts nothing.

`--command` takes one program and its arguments. For `;`, `|` or `>`, start a shell:

```bash
bgrun --name my-api -- sh -c "./prepare.sh; exec bun run server.ts"
```

Without `--name`, bgrun generates a date-based name such as `april-fifth`. If that name already exists, bgrun appends `-hhmmss`.

Short form — if you're already *in* the project directory:

```bash
bgrun --name my-api --command "bun run server.ts"
# bgrun uses current directory by default
```

### Listing processes

```bash
bgrun                  # Stream one compact status line per process
bgrun --json           # Fast machine-readable JSON
bgrun --json-full      # Verified JSON with ports and full status checks
bgrun --filter api     # Filter by group (BGR_GROUP env)
bgrun top              # Interactive CPU/RAM/ports monitor
bgrun top --once       # Print one resource snapshot and exit
bgrun --cpu --system   # System monitor sorted by CPU (implicitly enters top)
bgrun --top            # Alias for `bgrun top`
```

The default list prints each process as soon as it is inspected. It intentionally skips CPU/RAM sampling and keeps each row compact, for example `api  ● running  pid 1234  :3000  2h 14m`. Interactive `top` uses an alternate terminal screen and redraws in place; when stdout is not a TTY it automatically prints one snapshot and exits. Resource flags such as `--cpu`, `--memory`, `--ports`, and `--system` implicitly select the top view.

### Viewing a process

```bash
bgrun my-api           # Show status, PID, port, runtime, command
bgrun my-api --logs    # Show stdout + stderr interleaved
bgrun my-api --logs --log-stdout --lines 50  # Last 50 stdout lines only
```

### Stopping, restarting, deleting

```bash
bgrun --stop my-api       # Graceful stop (SIGTERM → SIGKILL)
bgrun --restart my-api     # Stop then start again with same command
bgrun --delete my-api      # Stop and remove from database
bgrun --clean              # Remove all stopped processes
bgrun --nuke               # ☠️  Delete everything
```

### Force restart

When a process is stuck or its port is orphaned:

```bash
bgrun --name my-api --command "bun run server.ts" --force
```

`--force` will:
1. Kill the existing process by PID
2. Detect all ports it was using (via OS `netstat`)
3. Kill any zombie processes still holding those ports
4. Wait for ports to free up
5. Start fresh

---

## Dashboard

bgrun ships with a built-in web dashboard for managing all your processes visually.

```bash
bgrun --dashboard
```

The dashboard provides:
- **Real-time process table** with status, PID, port, runtime
- **Start/stop/restart/delete** actions with one click
- **Log viewer** with monospace display and auto-scroll
- **Process detail drawer** with stdout/stderr tabs
- **Auto-refresh** every 5 seconds

### Dashboard port selection

The dashboard uses [Melina.js](https://github.com/7flash/melina.js) for serving and follows smart port selection:

| Scenario | Behavior |
|----------|----------|
| `bgrun --dashboard` | Starts on port 3000. If busy, auto-falls back to 3001, 3002, etc. |
| `BUN_PORT=4000 bgrun --dashboard` | Starts on port 4000. Fails with error if port is busy. |
| `bgrun --dashboard --port 5000` | Same as `BUN_PORT=5000` — explicit, no fallback. |
| Dashboard already running | Prints current URL and PID instead of starting a second instance. |

The actual port is always detected from the running process and displayed correctly in `bgrun` output.

---

## File Watching

For development, bgrun can watch for file changes and auto-restart:

```bash
bgrun --name frontend \
    --directory ~/projects/frontend \
    --command "bun run dev" \
    --watch
```

This monitors the working directory for changes and restarts the process when files are modified. Combine with `--force` to ensure clean restarts:

```bash
bgrun --name api \
    --command "bun run server.ts" \
    --watch \
    --force \
    --config .dev.toml
```

---

## Port Handling

bgrun automatically detects which TCP ports a process is listening on by querying the OS. This means:

- **No port configuration needed** — bgrun discovers ports from `netstat`
- **No environment variable assumptions** — bgrun doesn't guess `PORT` or `BUN_PORT`
- **Clean restarts** — `--force` kills all orphaned port bindings before restarting
- **Accurate display** — the port shown in `bgrun` output is the *actual* bound port

### How it works

```
1. bgrun spawns your process
2. Process starts and binds to a port (however it wants)
3. bgrun queries `netstat -ano` (Windows) or `ss -tlnp` (Linux)
4. bgrun finds all TCP LISTEN ports for the process PID
5. These ports are displayed in the table and used for cleanup
```

### Port conflict resolution

If you `--force` restart a process and its old port is still held by a zombie:

```
1. bgrun detects ports held by the old PID
2. Sends SIGTERM to the old process
3. Kills any remaining processes on those ports
4. Waits for ports to become free (up to 5 seconds)
5. Starts the new process
```

---

## Docker Integration

bgrun can manage Docker containers alongside regular processes:

```bash
# Start a Postgres container
bgrun --name postgres \
    --command "docker run --name bgr-postgres -p 5432:5432 -e POSTGRES_PASSWORD=secret postgres:16"

# Start a Redis container
bgrun --name redis \
    --command "docker run --name bgr-redis -p 6379:6379 redis:7-alpine"
```

### How bgrun handles Docker

bgrun is **Docker-aware** — when it detects a `docker run` command, it:

1. **Checks container status** via `docker inspect` instead of checking the PID
2. **Handles container lifecycle** — stops containers with `docker stop` on `bgrun --stop`
3. **Reports correct status** — shows Running/Stopped based on container state, not process state

### Docker Compose alternative

Instead of `docker-compose.yml`, use bgrun to orchestrate containers alongside your app:

```bash
#!/bin/bash
# start-stack.sh

# Database
bgrun --name db \
    --command "docker run --name bgr-db -p 5432:5432 \
              -v pgdata:/var/lib/postgresql/data \
              -e POSTGRES_DB=myapp \
              -e POSTGRES_PASSWORD=secret \
              postgres:16" \
    --force

# Cache
bgrun --name cache \
    --command "docker run --name bgr-cache -p 6379:6379 redis:7-alpine" \
    --force

# Your app (not Docker, just a regular process)
bgrun --name api \
    --directory ~/projects/my-api \
    --command "bun run server.ts" \
    --config production.toml \
    --force

# See everything
bgrun
```

The advantage over Docker Compose: your app processes and Docker containers are managed in the **same place** with the **same commands**.

---

## Caddy Reverse Proxy

bgrun pairs naturally with [Caddy](https://caddyserver.com/) for production deployments with automatic HTTPS.

### Basic setup

```bash
# Start your app on any port (bgrun detects it)
bgrun --name my-api --command "bun run server.ts" --force

# Check which port it got
bgrun
# → my-api  ● Running  :3000  bun run server.ts
```

**Caddyfile:**

```caddy
api.example.com {
    reverse_proxy localhost:3000
}

dashboard.example.com {
    reverse_proxy localhost:3001
}
```

### Multi-service setup

```bash
# Start services
bgrun --name api       --command "bun run api/server.ts"     --force
bgrun --name frontend  --command "bun run frontend/server.ts" --force
bgrun --name admin     --command "bun run admin/server.ts"    --force

# Start dashboard
bgrun --dashboard
```

### Managing Caddy with bgrun

You can even manage Caddy itself as a bgrun process:

```bash
bgrun --name caddy \
    --directory /etc/caddy \
    --command "caddy run --config Caddyfile" \
    --force
```

Now `bgrun` shows your entire stack — app servers, databases, and reverse proxy — in one place.

---

## TOML Configuration

bgrun loads TOML config files and flattens them into environment variables:

```bash
bgrun --name api --command "bun run server.ts" --config production.toml
```

```toml
# production.toml
[server]
port = 3000
host = "0.0.0.0"

[database]
url = "postgresql://localhost/myapp"
pool_size = 10

[auth]
jwt_secret = "your-secret-here"
session_ttl = 3600
```

**Becomes:**
```
SERVER_PORT=3000
SERVER_HOST=0.0.0.0
DATABASE_URL=postgresql://localhost/myapp
DATABASE_POOL_SIZE=10
AUTH_JWT_SECRET=your-secret-here
AUTH_SESSION_TTL=3600
```

The convention: `[section]` becomes the prefix, `key` becomes the suffix, joined with `_`, uppercased.

If no `--config` is specified, bgrun looks for `.config.toml` in the working directory automatically.

### Loading config env without managing the process

Run a command in the current terminal with config env applied:

```bash
bgrun inline -- bun run dev
```

Print shell commands that export config values into your current shell:

```powershell
Invoke-Expression (bgrun envit)
```

```bash
eval "$(bgrun envit --shell sh)"
```

---

## Lifecycle safety model

bgrun keeps lifecycle state deliberately small. The registry stores durable process intent plus the last known ownership proof (`pid` + process birth identity). Running/stopped state is derived from the operating system rather than persisted as a second source of truth.

Every start, restart, stop, and delete is serialized by a per-process filesystem lock. Before bgrun terminates a registered PID, it verifies that the recorded birth identity still matches and that this bgrun home started the process: by the home marker in its environment, or for services of older versions by the start history or the log files it writes to. For a bgrun 3 record without a birth identity, an explicit stop or restart on macOS or Linux requires both default log files open in the process, a matching command and folder, and a birth time within five seconds before registration. bgrun checks the birth identity again before sending a signal. A matching command or folder is never enough. If ownership cannot be proven, bgrun refuses the destructive action instead of risking an unrelated process.

Start and restart own the spawned child until startup verification and registry replacement succeed. If verification or registration fails, bgrun cleans up that locally-owned child. Configuration restarts rebuild the effective environment from the persisted config path and environment intent metadata.

The core lifecycle does not use revisions, launch tokens, desired-state fields, or pending-launch transaction records. bgrun is a local process manager: locks serialize normal mutations, ownership identity protects destructive operations, and live inspection reconciles stale registrations.

---

## Programmatic API

The SDK has two first-class usage modes: a lazy default singleton for normal applications and explicit instances for isolated stores, tests, or multi-tenant runtimes.

> **Packaging note:** the CLI ships from `dist/index.js`, the Bun programmatic API resolves through `dist/api.js`, and the dashboard backend uses built `dist/*` runtime artifacts via `dashboard/lib/runtime.ts`.
> Importing `bgrun` does not open SQLite. Storage is initialized lazily on first use.

```bash
bun add bgrun
```

### Default singleton

```typescript
import bgrun from "bgrun"

bgrun.configure({
  home: ".data/bgrun",
})

await bgrun.start({
  name: "api",
  command: "bun run server.ts",
  cwd: "./server",
})

await bgrun.restart("api")
await bgrun.stop("api")

const api = await bgrun.get("api")
const processes = await bgrun.list()
const logs = await bgrun.logs("api", { lines: 100 })
```

`configure()` must run before the default singleton is first used. After initialization, its storage identity is immutable.

### Explicit instances

Use `createBgrun()` when a library or server needs isolated state instead of the process-wide default:

```typescript
import { createBgrun } from "bgrun"

const local = createBgrun({
  home: ".data/local-bgrun",
  db: "processes.sqlite",
})

const staging = createBgrun({
  home: ".data/staging-bgrun",
})

await local.ensure({
  name: "api",
  command: "bun run server.ts",
  cwd: "./server",
})

console.log(await local.list())
console.log(await staging.list())
```

Instances use independent runtime contexts. Database access, default log paths, lifecycle locks, watcher state, and resource queries resolve against the active instance rather than a module-global database.

### Named convenience functions

The default singleton is also available through named delegates:

```typescript
import { start, list, stop } from "bgrun"

await start({
  name: "worker",
  command: "bun run worker.ts",
  cwd: "./worker",
})

console.log(await list())
await stop("worker")
```

### SDK surface

The primary process-manager API is intentionally small:

```typescript
interface Bgrun {
  start(options: StartOptions): Promise<ManagedProcess>
  ensure(options: StartOptions): Promise<ManagedProcess>
  restart(name: string, options?: RestartOptions): Promise<ManagedProcess>
  stop(name: string): Promise<ManagedProcess>
  remove(name: string): Promise<void>

  get(name: string): Promise<ManagedProcess | null>
  list(options?: ListOptions): Promise<ManagedProcess[]>

  logs(name: string, options?: LogOptions): Promise<ProcessLogs>
  resources(options?: ResourceSnapshotOptions): Promise<ResourceSnapshotRow[]>

  adopt(options: AdoptOptions): Promise<ManagedProcess>
  release(name: string): Promise<ManagedProcess>
  history(name: string, options?: { limit?: number }): Promise<HistoryEntry[]>
  guardStatus(): Promise<{ running: boolean; pid: number | null }>
  installBoot(): Promise<BootStatus>
  bootStatus(): Promise<BootStatus>
  removeBoot(): Promise<BootStatus>
  job(options: JobOptions): Promise<JobResult>
}
```

`get()` and `list()` return live managed-process state, including verified status, PID, and ports. The status is `unknown` when bgrun cannot find out, for example while Docker does not answer; it is never reported as `stopped` then. Callers do not need to combine database rows with PID checks manually.

Low-level database/platform exports remain available for advanced tooling and compatibility. `handleRun()` and `handleStop()` remain exported but are deprecated as SDK entry points; use `start()`, `restart()`, and `stop()` instead.

---

### Groups and failed starts

```ts
const b = createBgrun({ home: "/path/to/home" });
await b.start({ name: "api", command: "bun", argv: ["bun", "server.ts"], group: "project-1", env: { PORT: "4000" } });
await b.list({ group: "project-1" });                            // only that group; survives restart
await b.stop("api");                                           // ends the whole process tree
```

`start`, `ensure` and `restart` also take `guard`, `memoryLimitMb`, `swapLimitMb`, `outOfMemoryEnds`, `cpuLimit`, `processLimit`, `sandbox: { writable, hide }`, `control`, `umask`, `afterStart`, `everySeconds`, `runTimeoutSeconds`, `stopTimeoutMs` (default 10 000) and `envFile`. They are kept across restarts.

A start that dies right away throws an error with the exit code and the last stderr lines. Output and error logs are appended and kept across restarts.

### Put a running service under bgrun

```ts
await b.adopt({
  name: "web",
  pid: 1234,
  expect: { command: "server.ts", cwd: "/srv/web", port: 4000 }, // checked now
  argv: ["/bin/sh", "-c", "exec bun server.ts --port $PORT"],    // used at the next start
  cwd: "/srv/web",
  env: { PORT: "4000" },
  group: "project-1",
  stdout: "/srv/web/out.log",
  stderr: "/srv/web/err.log",
  guard: true,
})
await b.release("web")          // forget it; the process and its logs stay
await b.start({ name: "web" })  // start a stopped service with everything saved
```

The process keeps its PID. `adopt` refuses a name or PID that is already registered, a process of another user and any failed `expect`. bgrun cannot read the environment of a running process, so pass what the next start needs in `env` or `envFile`. Turn off whatever restarted the service before. Not available on Windows.

`remove` stops the service and deletes its logs; `release` does neither.

## Migrating from PM2

If you're coming from PM2, here's a direct mapping of commands:

### Command mapping

| PM2 | bgrun |
|-----|-------|
| `pm2 start app.js --name api` | `bgrun --name api --command "node app.js"` |
| `pm2 start app.js -i max` | *(cluster mode not supported — use multiple named processes)* |
| `pm2 list` | `bgrun` |
| `pm2 show api` | `bgrun api` |
| `pm2 logs api` | `bgrun api --logs` |
| `pm2 logs api --lines 50` | `bgrun api --logs --lines 50` |
| `pm2 stop api` | `bgrun --stop api` |
| `pm2 restart api` | `bgrun --restart api` |
| `pm2 delete api` | `bgrun --delete api` |
| `pm2 flush` | `bgrun --clean` |
| `pm2 kill` | `bgrun --nuke` |
| `pm2 monit` | `bgrun --dashboard` |
| `pm2 save` / `pm2 resurrect` | *(automatic — processes persist in SQLite)* |

### ecosystem.config.js → TOML + shell script

**PM2 ecosystem file:**

```javascript
// ecosystem.config.js
module.exports = {
  apps: [
    {
      name: 'api',
      script: 'server.js',
      cwd: './api',
      env: { PORT: 3000, NODE_ENV: 'production' },
    },
    {
      name: 'worker',
      script: 'worker.js',
      cwd: './workers',
      env: { QUEUE: 'default' },
    },
  ],
}
```

**bgrun equivalent:**

```toml
# api.toml
[server]
port = 3000

[node]
env = "production"
```

```bash
#!/bin/bash
# start.sh
bgrun --name api    --directory ./api     --command "node server.js" --config api.toml --force
bgrun --name worker --directory ./workers --command "node worker.js" --force
```

### Key differences

1. **No cluster mode** — bgrun manages independent processes. For multi-core, run multiple named instances (`api-1`, `api-2`) behind a load balancer.

2. **`pm2 startup` is `bgrun boot install`** — one entry per bgrun home brings every guarded service back after a reboot. See [Start at boot](#start-at-boot).

3. **Built-in log rotation** — bgrun automatically rotates logs when they exceed 10MB, keeping the last 5000 lines. Manual rotation is also available via the dashboard API.

4. **Bun required** — bgrun runs on Bun, but the *processes it manages* can be anything: Node.js, Python, Ruby, Go, Docker, shell scripts.

---

## Process Dependencies

bgrun supports declaring process startup dependencies via the `BGR_DEPENDS_ON` environment variable:

```bash
# Start a price listener (no dependencies)
bgrun --name price-feed --command "bun run sqd.ts" --force

# Start a worker that depends on the price feed
BGR_DEPENDS_ON=price-feed bgrun --name mm-worker --command "bun run worker.ts" --force
```

When you start `mm-worker`, bgrun will automatically start `price-feed` first if it's not already running.

### Features

- **Topological sort** — processes start in correct dependency order
- **Cycle detection** — bgrun warns if dependencies form a cycle
- **Auto-start** — unmet dependencies are started automatically
- **API** — `GET /api/deps` returns the full dependency graph with startup order

### Setting dependencies via API

```bash
curl -X POST http://localhost:3001/api/deps \
  -H 'Content-Type: application/json' \
  -d '{"name": "mm-worker", "dependsOn": ["price-feed", "redis"]}'
```

---

## Log Rotation

bgrun includes automatic log rotation to prevent unbounded log file growth:

- **Size-based rotation**: a file above 10 MB keeps its newest lines, at most 5000 lines and 5 MB
- **Automatic checks**: every 60 seconds by the guard or the dashboard, whichever runs
- **Rotation header**: rotated files start with a timestamp
- **History**: the part that is cut off is kept compressed for 7 days, at most 200 MB per log
- **Times**: `bgrun api --logs --times` shows the UTC time of every line, `--since 2h` also reads the history. The guard records them to about 2 seconds; `≤` marks a line written before that time while no guard was watching
- **Manual rotation**: through the dashboard API

```bash
# Check log sizes
curl http://localhost:3001/api/logs/rotate

# Force rotation now
curl -X POST http://localhost:3001/api/logs/rotate
```

---

## Guard (Auto-Restart)

```bash
bgrun --name api --command "bun server.ts" --guard   # start guarded
bgrun api --guard                                     # guard a service that already runs
bgrun api --guard-off
bgrun api --history                                   # starts and restarts with their reason
```

One guard process per bgrun home checks all guarded services every 2 seconds.

| Event | What the guard does |
|---|---|
| Crash | Restarts it; repeated crashes wait 1 s, 2 s, 4 s … up to 5 minutes. Two stable minutes reset the delay |
| Memory at `--memory-limit` | Starts it again after Linux ended it, and records `memory` in `--history` |
| Memory at `--memory-limit` with `--out-of-memory-ends program` | Leaves the service running and records the ended program in `--history` |
| Memory above `memory_limit = "500m"` under `[bgr]` in `.config.toml`, or `BGR_MEMORY_LIMIT: "500m"` in the SDK's `env` | Restarts it after three high readings, 2 seconds apart; works without root and on macOS. A shell variable or `--env-file` does not set this size |
| `bgrun --stop` | Leaves it stopped, also after a reboot |
| The guard itself dies | Services keep running; the [boot entry](#start-at-boot) starts the guard again within a minute |

A guarded service gets a clean environment: `PATH`, `HOME`, locale and what you pass with `--env-file`, a TOML config or the SDK's `env`. Other shell variables are not inherited, so a restart by the guard behaves like the first start.

---

## Start at boot

```bash
bgrun boot install   # one entry for this bgrun home
bgrun boot status
bgrun boot remove
```

| System | Entry |
|---|---|
| Linux | one crontab line of the current user; with `--user`, one line per account in root's crontab |
| macOS | one launchd agent, active while the user is logged in |

The entry runs every minute and exits at once while the guard runs. After a reboot, or when the guard was killed, it starts the guard, which starts every guarded service that was not stopped on purpose.

Install bgrun permanently first (`bun install -g bgrun`); a temporary `bunx` copy is refused.

### Several users on one server

Each Linux user has their own bgrun home, guard and boot entry, so apps of different users cannot read each other's settings or logs. Root manages them with `--user`:

```bash
bgrun --user shop --name shop --directory /opt/shop \
  --command "/usr/local/bin/bun server.ts" \
  --env-file /var/lib/shop/app.env --memory-limit 500m --stop-timeout 20
bgrun --user shop boot install
bgrun --user shop
```

`--env-file` is a `KEY=VALUE` file that only its user can read (`chmod 600`). bgrun reads it at every start and stores its path, never its values.

Install the boot entry as root with `--user`: the guard and its services then run outside cron's process group, so an app that runs out of memory cannot stop cron.

`--all-users` lists the services of all accounts, or finds the one a command names:

```bash
bgrun --all-users
bgrun --all-users --restart shop
```

---

## Limits and isolation

```bash
bgrun --user shop --name shop --directory /opt/shop --command "bun server.ts" --guard \
  --memory-limit 768m --cpu-limit 2.5 --process-limit 512 \
  --read-only --writable /var/lib/shop --hide /srv/other --umask 0077 \
  --after-start "/opt/shop/announce.sh"
```

| Option | SDK field | Effect | Needs |
|---|---|---|---|
| `--memory-limit 768m` | `memoryLimitMb: 768` | Linux ends the service at the limit and the guard starts it again; turns the guard on | Linux, run as root: with `--user <account>`, or for root's own services |
| `--swap-limit 256m` | `swapLimitMb: 256` | Swap the service may use. Without it, a service with a memory limit gets none | as `--memory-limit` |
| `--out-of-memory-ends program` | `outOfMemoryEnds: 'program'` | At the memory limit Linux ends one program, normally the largest one the service started, and the service runs on; `--history` records `program_out_of_memory`. The default, `service`, ends the whole service and the guard starts it again. Turns the guard on | as `--memory-limit` |
| `--cpu-limit 2.5` | `cpuLimit: 2.5` | Processor cores for the service and everything it starts | as `--memory-limit` |
| `--process-limit 512` | `processLimit: 512` | Processes and threads at once | as `--memory-limit` |
| `--read-only` | `sandbox: {}` | Read-only system, private `/tmp`, `/var/tmp` and `/dev`, other processes hidden, no new privileges | Linux with bubblewrap (`bwrap`), an account other than root |
| `--writable <path>`, `--hide <path>` | `sandbox: { writable: [], hide: [] }` | Exceptions to `--read-only`, which they turn on; repeatable. The most specific path wins. The bgrun home is always hidden. Logs, `--env-file` and the config file must lie outside the writable folders; `--no-config` skips the config file | as `--read-only` |
| `--control <service>` | `control: ["shop"]` | With `--read-only`: [approved services](#approved-services-for-an-isolated-service) it may list, restart and read the logs of; repeatable. Turns the guard on | as `--read-only`, and `kernel.yama.ptrace_scope` 1 or higher |
| `--umask 0077` | `umask: "0077"` | Permissions of new files | |
| `--after-start <cmd>` | `afterStart` | Shell command after every start, with the same isolation, for at most 60 seconds. A failure goes to `--history` | |

bgrun refuses to start a service when it cannot apply one of these. On macOS it refuses the limits, `--read-only`, `--writable`, `--hide` and `--control`; `--umask` and `--after-start` work.

To remove a saved option, pass `null` for its SDK field to `restart`.

With `--out-of-memory-ends program` the guard also sets which programs Linux prefers to end, at the service limit and when the whole machine runs short: first commands started by the service's programs, then those programs, then the main program. Size still counts: a main program that uses far more memory than the others can end first, and the guard then starts the service again. A new program gets its place within about 2 seconds.

On Linux the list marks a guarded service that has no memory limit with `! no memory limit`; `--json` and the SDK have it in `warnings`.

A service that root started with `--user` can give one command its own limit, without root:

```typescript
const { exitCode, outOfMemory } = await b.job({ argv: ["bun", "test"], cwd, memoryLimitMb: 800, swapLimitMb: 0 })
```

The command then counts against its own limit and not against the service's. This does not work inside `--read-only`, where bgrun refuses the job.

At the process limit Linux refuses new processes and the service runs on; the guard records it in `--history`. Without `--read-only`, a hostile service could lift its own limits, because they belong to its account.

### Approved services for an isolated service

An isolated service sees neither the bgrun home nor other processes. `--control` lets its main program handle named services of the same account:

```bash
bgrun --user shop --name panel --directory /opt/panel --read-only --writable /var/lib/panel \
  --control shop --control mail -- bun server.ts
```

```typescript
import { createServiceControl } from "bgrun"; // inside panel

const services = createServiceControl();
await services.list();                       // name, group, status, pid, ports, startedAt, cwd, guarded, warnings
await services.get("shop");                  // null when it is not approved or does not exist
await services.logs("shop", { lines: 200 }); // the last lines: 100 unless given, at most 1000
await services.restart("shop");              // also starts a stopped service
```

- Nothing else is possible: no stop, no other command, no change of settings. A restart uses what bgrun saved for the service and is recorded in its `--history` as `restart_requested`.
- Only the program bgrun starts may ask. What it starts itself is refused, so a start script must end in `exec`.
- To change the approved services while it runs, call `createBgrun({ user: "shop" }).ensure({ name: "panel", control: [...] })` as root, or `ensure` as the account itself. The first approval needs a restart.
- The guard answers the requests, so it cannot be turned off while services are approved.
- An approved service runs with its own isolation, or with none. If the isolated service can write that service's code or `.config.toml`, a restart runs what it wrote.

---

## Jobs

```bash
# again 15 seconds after each run ended, so runs never overlap
bgrun --name check --directory /opt/shop --command "/opt/shop/check.sh" --every 15 --run-timeout 60

# once: shows the output, returns the exit code (124 after the time limit), leaves nothing running
bgrun --user shop-test job --directory /opt/shop --run-timeout 900 --memory-limit 1g -- bun test
```

```typescript
const { exitCode, timedOut, outOfMemory, stdout } = await b.job({ argv: ["bun", "test"], cwd: "/opt/shop", runTimeoutSeconds: 900 })
```

| Option | SDK field | Effect |
|---|---|---|
| `--every <s>` | `everySeconds` | Runs the command again this many seconds after it ended; turns the guard on |
| `--run-timeout <s>` | `runTimeoutSeconds` | Ends a run that takes longer. With `--every` it needs the `timeout` command, which macOS lacks: `brew install coreutils` |

`job` also takes the limits, isolation, `--umask`, `--env-file` and `--stop-timeout`. It ignores `--after-start`, `--every` and `--group`.

---

## Remote machines

Add `--host` to any command. It runs over your existing SSH key; no port is opened, and the other machine only needs bgrun.

```bash
bgrun --host root@server --user shop
bgrun --host root@server --user shop shop --logs --lines 50
bgrun --host root@server --user shop --restart shop
bgrun --host root@server --user shop --stop shop
```

```typescript
const all = createBgrun({ host: "root@server", allUsers: true })
await all.list()              // every row has its user
const shop = createBgrun({ host: "root@server", user: "shop" })
await shop.list()
await shop.restart("shop")
```

When `bgrun` is not on the remote `PATH`, set `BGRUN_REMOTE_COMMAND` for the CLI or `command` in the SDK.

---

## Edge Cases & Behaviors

### What happens when a process crashes?

bgrun records the process as **Stopped**. The PID and log files are preserved so you can inspect what happened:

```bash
bgrun my-api --logs --log-stderr
```

To restart it automatically, use the [guard](#guard-auto-restart).

### What happens on `bgrun --force` if the port is stuck?

bgrun queries the OS for all TCP ports held by the old PID, kills them, and waits up to 5 seconds for cleanup. If ports are still held after that, the new process starts anyway (and will likely pick a different port).

### What happens if I start two processes with the same name?

The new process replaces the old one. If the old one is still running, use `--force` to kill it first. Without `--force`, bgrun will refuse to start if a process with that name is already running.

### What happens if bgrun itself is killed?

The managed processes keep running — they're independent OS processes. When you run `bgrun` again, it reconnects to the SQLite database and checks which PIDs are still alive. Dead processes are marked as **Stopped**.

### What about Windows?

bgrun works on Windows. Process management uses `taskkill` and `wmic` instead of Unix signals. Port detection uses `netstat -ano`. The dashboard runs in your browser, so it works everywhere.

### Can I manage processes on a remote server?

Yes, over SSH. See [Remote machines](#remote-machines).

---

## Custom Log Paths

By default, logs go to `~/.bgr/<name>-out.txt` and `~/.bgr/<name>-err.txt`. Override with:

```bash
bgrun --name api \
    --command "bun run server.ts" \
    --stdout /var/log/api/stdout.log \
    --stderr /var/log/api/stderr.log
```

Or provide a directory and let `bgrun` derive both log filenames from the process name:

```bash
bgrun --name api \
    --command "bun run server.ts" \
    --logs-dir /var/log/api
```

---

## Process Groups

Tag processes with `BGR_GROUP` to organize and filter them:

```bash
BGR_GROUP=prod bgrun --name api         --command "bun run server.ts" --force
BGR_GROUP=prod bgrun --name worker      --command "bun run worker.ts" --force
BGR_GROUP=dev  bgrun --name dev-server  --command "bun run dev"       --force

# Show only production processes
bgrun --filter prod

# Show only dev processes
bgrun --filter dev
```

---

## Git Integration

Pull the latest changes before starting:

```bash
bgrun --name api \
    --directory ~/projects/api \
    --command "bun run server.ts" \
    --fetch \
    --force
```

`--fetch` runs `git pull` in the working directory before starting the process. Combine with `--force` for a clean deploy workflow:

```bash
# Deploy script
bgrun --name api --directory /var/www/api --command "bun run server.ts" --fetch --force
```

---

## File Structure

```
~/.bgr/
├── bgr.sqlite              # Process database (SQLite)
├── myapp-out.txt           # stdout logs
├── myapp-err.txt           # stderr logs
├── bgr-dashboard-out.txt   # Dashboard stdout
└── bgr-dashboard-err.txt   # Dashboard stderr
```

All state lives in `~/.bgr/`. To reset everything, delete this directory.

---

## Full CLI Reference

| Option | Description | Default |
|--------|-------------|---------|
| `--name <name>` | Process name | *(required for start)* |
| `--directory <path>` | Working directory | Current directory |
| `--command <cmd>` | Command to execute | *(required for start)* |
| `--config <path>` | TOML config file for env vars | `.config.toml` |
| `--force` | Kill existing process and ports before starting | `false` |
| `--fetch` | Git pull before starting | `false` |
| `--guard` / `--guard-off` | Turn automatic restart on or off | off |
| `--env-file <path>` | Private `KEY=VALUE` file, never stored or shown | - |
| `--memory-limit <size>` | [Memory limit](#limits-and-isolation) enforced by Linux, such as `500m`; turns the guard on | - |
| `--swap-limit <size>` | [Swap](#limits-and-isolation) for the service, such as `256m` | none with a memory limit |
| `--out-of-memory-ends <what>` | [What ends](#limits-and-isolation) at the memory limit: `service` or `program` | `service` |
| `--cpu-limit <cores>` / `--process-limit <n>` | Limits enforced by Linux | - |
| `--read-only`, `--writable <path>`, `--hide <path>` | [Isolation](#limits-and-isolation) | - |
| `--control <service>` | [Approved service](#approved-services-for-an-isolated-service) of an isolated one | - |
| `--umask <mask>` | Permissions of new files | - |
| `--after-start <cmd>` | Shell command after every start | - |
| `--every <s>` / `--run-timeout <s>` | [Repeat](#jobs) a command; limit each run | - |
| `job [options] -- <cmd>` | Run a command [once](#jobs) | - |
| `--stop-timeout <s>` | Seconds between the stop signal and a forced kill | `10` |
| `--group <name>` | Group for `--filter` | - |
| `--history` | Starts and guard restarts of a service | - |
| `--user <name>` | Run the command as another Linux user (needs root) | - |
| `--all-users` | List the services of all accounts, or find one by name (needs root) | - |
| `--host <ssh host>` | Run the command on another machine over SSH | - |
| `boot install\|status\|remove` | Start guarded services at boot | - |
| `--watch` | Auto-restart on file changes | `false` |
| `--stdout <path>` | Custom stdout log path | `~/.bgr/<name>-out.txt` |
| `--stderr <path>` | Custom stderr log path | `~/.bgr/<name>-err.txt` |
| `--home <path>` | Separate bgrun home with its own services and guard | `~/.bgr` |
| `--db <path>` | Custom SQLite database path | `~/.bgr/bgr.sqlite` |
| `--json` | Output process list as JSON | `false` |
| `--json-full` | Verify status and ports before JSON output | `false` |
| `--filter <group>` | Filter list/top by `BGR_GROUP` | *(show all)* |
| `--top` | Alias for `bgrun top` | `false` |
| `--cpu` | Sort top by CPU | `false` |
| `--memory` | Sort top by memory | `true` for top |
| `--ports` | Top: only processes with listening ports | `false` |
| `--system` | Top: include system processes | `false` |
| `--once` | Top: print one snapshot and exit | `false` |
| `--interval <seconds>` | Top refresh interval | `2` |
| `--limit <n>` | Top result limit | `30` for system top |
| `--logs` | Show process logs | `false` |
| `--log-stdout` | Show only stdout | `false` |
| `--log-stderr` | Show only stderr | `false` |
| `--lines <n>` | Number of log lines | All |
| `--times` / `--since <time>` | Log lines with their UTC time; since `10m`, `2h`, `3d` or a date | - |
| `--stop <name>` | Stop a process | - |
| `--restart <name>` | Restart a process | - |
| `--delete <name>` | Delete a process | - |
| `--clean` | Remove stopped processes | - |
| `--nuke` | Delete ALL processes | - |
| `--dashboard` | Launch web dashboard | - |
| `--port <number>` | Port for dashboard | 3000 |
| `--version` | Show version | - |
| `--help` | Show help | - |

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `BGRUN_HOME` | SDK/CLI state directory | `~/.bgr` |
| `BGRUN_DB` | SQLite filename or absolute path | `bgrun.sqlite` |
| `DB_NAME` | Custom database file name | `bgr` |
| `BGR_GROUP` | Assign process to a group | *(none)* |
| `BGR_KEEP_ALIVE` | Enable guard auto-restart for this process | `false` |
| `BGR_DEPENDS_ON` | Comma-separated list of process dependencies | *(none)* |
| `BUN_PORT` | Dashboard port (explicit, no fallback) | *(auto: 3000+)* |

---

## Requirements

- [Bun](https://bun.sh) 1.3.10 or newer

---

## License

MIT

---

<div align="center">

Built with ⚡ Bun

</div>
