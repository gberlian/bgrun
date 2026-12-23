---
name: bgrun
description: Use to start, restart, stop or inspect any app, tunnel or background job, on this machine or a server. Everything runs through bgrun; never create a systemd unit or timer, or add another supervisor.
---

# bgrun

## The rule

**Every app, tunnel and job runs through bgrun.**

- Never create, enable or generate a systemd unit, timer or path, and never use `systemd-run`.
- Never add another supervisor: no pm2, no hand-written launchd agent or cron line, no `nohup` or `&`. `bgrun boot install` makes the one boot entry bgrun needs.
- If bgrun lacks something, add it to bgrun. Do not work around it.

This text describes bgrun 4.3.0; check with `bgrun --version`.

## Start

```bash
bgrun --name my-api --directory /path/to/app --command 'bun run server.ts' \
  --env-file /path/to/app.env --guard --stop-timeout 20 --group shop
```

| Option | SDK | Effect |
|---|---|---|
| `--guard` | `guard` | restarts it after a crash, with growing pauses if it keeps crashing |
| `--env-file` | `envFile` | `KEY=VALUE` file, `chmod 600`, read at every start |
| `--stop-timeout` | `stopTimeoutMs` | seconds (SDK: ms) to finish before it is killed; default 10 s |
| `--group` | `group` | for `bgrun --filter shop` |
| `--umask 0077` | `umask` | permissions of new files |
| `--after-start '<cmd>'` | `afterStart` | runs after every start, at most 60 s; a failure goes to `--history` |
| `--no-config` | | skips the `.config.toml` in the service folder, which is otherwise loaded as variables |
| `--force` | | replaces the service of that name |

- Put secrets only in the env file: other environment values are shown by `--json`.
- A guarded service does not inherit your shell's variables. Pass what it needs.
- Every option is saved and applied again at each restart, recovery and boot. Change one with `bgrun --restart my-api <option>`.

## Limits and isolation (Linux)

```bash
# as root, for the account that runs the app
bgrun --user shop --name shop --directory /opt/shop --command 'bun server.ts' --guard --no-config \
  --memory-limit 768m --cpu-limit 2.5 --process-limit 512 \
  --read-only --writable /var/lib/shop --hide /srv/other
```

| Option | SDK | Effect |
|---|---|---|
| `--memory-limit 768m` | `memoryLimitMb` | Linux ends the service at the limit; the guard starts it again and records `memory` |
| `--cpu-limit 2.5` | `cpuLimit` | processor cores |
| `--process-limit 512` | `processLimit` | processes and threads; more are refused and recorded as `process_limit` |
| `--read-only` | `sandbox: {}` | read-only system, private `/tmp` and `/dev`, other processes hidden, no new privileges |
| `--writable <path>` | `sandbox.writable` | a folder it may write to; repeatable |
| `--hide <path>` | `sandbox.hide` | a file or folder it cannot see; repeatable |

- Limits need root with `--user`. Isolation needs bubblewrap and an account other than root.
- bgrun refuses the start when it cannot apply one of these. macOS supports none of them.
- Keep logs, the env file and the config file outside the writable folders, or the start is refused.
- Stop ends every process the service started, including detached ones. On macOS a process that detached and lost its parent is not found.

## Jobs

```bash
# repeating: 15 s after each run ended, so runs never overlap
bgrun --name check --directory /opt/shop --command /opt/shop/check.sh --every 15 --run-timeout 60

# once: prints the output, returns the exit code (124 after the time limit), leaves nothing running
bgrun --user shop job --directory /opt/shop --run-timeout 900 -- bun test
```

SDK: `everySeconds` and `runTimeoutSeconds` with `start`; `await b.job({ argv, cwd, runTimeoutSeconds })` returns `exitCode`, `timedOut`, `outOfMemory`, `stdout` and `stderr`.

## Inspect and control

```bash
bgrun --json                       # all services; --json-full adds checked status and ports
bgrun my-api --logs --lines 50     # --log-stderr for errors only; --times, --since
bgrun my-api --history             # starts, stops, guard restarts and limits reached
bgrun --restart my-api             # after changing its code or env file
bgrun --stop my-api                # stays stopped, also after a reboot, until --restart
bgrun my-api --guard               # or --guard-off
bgrun --delete my-api              # stop it and forget it
```

`running` only means the process exists: request its address and read its logs too. `unknown` means bgrun could not find out; it does not mean stopped.

## Start at boot

```bash
bgrun boot install                 # once per account; brings back every guarded service
bgrun boot status
bgrun boot remove
```

On a server run it as root with `--user <account>`, so the services stay outside cron's process group. On macOS it works while the user is logged in.

## Accounts and other machines

Each Linux account has its own services, guard and boot entry.

```bash
bgrun --user shop --restart my-api             # as root
bgrun --all-users                              # one list; also finds the service a command names
bgrun --host root@server --user shop --json    # over your existing SSH key; no port is opened
```

## SDK

Code that manages services uses the SDK, not shell commands:

```ts
import { createBgrun } from "bgrun";

const b = createBgrun();           // this account; { host: "root@server", user: "shop" } for a server
await b.ensure({                   // starts it, or leaves the running one alone
  name: "my-api",
  command: "bun run server.ts",
  cwd: "/path/to/app",
  env: { PORT: "4000" },
  group: "shop",
  guard: true,
});
await b.list({ group: "shop" });   // status, pid, ports
await b.logs("my-api", { lines: 50 });
await b.history("my-api");
await b.restart("my-api");
await b.stop("my-api");
await b.start({ name: "my-api" }); // again, with everything saved
await b.remove("my-api");          // stops it and deletes its logs
```

For an isolated test, pass `home: "/tmp/some-folder"` (`--home` on the command line).

## Do not

- `--stop-all`, `--restart-all`, `--nuke`, `--clean`: they act on every service of the account, including other projects'.
- `--force` or `--kill-port` before checking whose service or port it is: they kill it.
- Restart the service you are running inside: it ends your own task.
