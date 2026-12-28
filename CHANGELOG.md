# Changelog

## 4.5.0
- `--control <service>` (`control`) with `createServiceControl()`: the main program of a `--read-only` service can list, restart and read the logs of approved services of its account. Commands it starts, other services and every other action are refused.
- The npm package includes `src/` again, without tests. A program that loads `src/sdk.ts` or `src/control.ts`, because an install from GitHub has no `dist`, now works with both.

## 4.4.1
- Fix: the refusal of `--memory-limit` on macOS and without root, and the README, name the places where the guard's restart size can be set: `[bgr] memory_limit` in `.config.toml` or `BGR_MEMORY_LIMIT` in the SDK's `env`. A shell variable or `--env-file` never set it.

## 4.4.0
- `--out-of-memory-ends program` (`outOfMemoryEnds`): at the memory limit only the program that ran out ends, and the service keeps running. `--history` records it as `program_out_of_memory`. The default stays: the whole service ends and starts again.
- `--swap-limit` (`swapLimitMb`): swap for a service. Without it, a service with a memory limit still gets none.
- With `--out-of-memory-ends program`, Linux prefers to end the programs a service started rather than its main program, also when the whole machine runs short.
- A guarded service without a memory limit is marked in the list on Linux, and has `warnings` in `--json` and the SDK.
- Fix: `stop` and other commands wait up to 5 seconds while another bgrun process writes to the database. Before, they could fail at once with `database is locked`.

## 4.3.2
- Fix: a mistyped or unknown command, such as `bgrun bot status` or `bgrun stop api`, is refused with a hint. Before, bgrun tried to start it as a service and left empty log files.
- Fix: on macOS with Bun 1.2, the guard brought back only one of several guarded services that had ended together, such as after a reboot.
- Fix: the boot entry still works after an upgrade of Bun removed the version that installed it.

## 4.3.1
- Fix: a running service that bgrun 3 recorded without a start time can be stopped and restarted, when both default log files, the command, working folder and registration time match. The guard no longer takes it for a crashed service.

## 4.3.0
- Fix: services start on macOS (process identity check no longer relies on /proc).
- Recovered from npm 4.1.3 and 4.2.0: host memory, managed commands, resource snapshots, port discovery.
- SDK: `group` start option (kept across restarts, `list({group})`), failed starts report the exit code and last error lines, `stop` ends the whole process tree on macOS and Linux.
- One guard per bgrun home replaces the separate watcher of each service. Crash restarts wait 1 s, 2 s, 4 s … up to 5 minutes.
- `bgrun boot install|status|remove`: one crontab line (Linux) or launchd agent (macOS) brings the guard and guarded services back after a reboot or a killed guard.
- `--env-file`, `--memory-limit`, `--stop-timeout`, `--group`, `--history`, and the same options in the SDK.
- `--user` runs a command as another Linux user; `--host` runs it on another machine over SSH. SDK: `createBgrun({ host, user })`.
- Stop waits for a clean exit (10 s by default) before killing, and leaves other bgrun services in the process tree running.
- Changed: guarded services no longer inherit the variables of the shell that started them.
- Changed: the bgrun home and database are readable only by their user.
- Fix: looking at a crashed guarded service no longer keeps the guard from restarting it.
- Fix: ports, CPU and memory of a service include the processes it starts, such as the server behind `bun run start`.
- SDK: `adopt` puts a running service under bgrun without a restart: `expect` proves the process, the other options are saved for the next start. `release` forgets a service without stopping it. `start({ name })` starts a stopped service with everything saved.
- Fix: restarting a service no longer ends the same service of another bgrun home.
- Fix: stop, restart and remove refuse a process that this bgrun home cannot prove it started, also when an older version saved the PID of another home's service.
- Fix: a service can be restarted right after it was killed.
- Fix: `detached` is kept at later restarts.
- Fix: on macOS, stopping a service wrapped in a system shell also ends the server behind it.
- Fix: on macOS, a changed time zone or language no longer makes running services look stopped.
- Changed: `sh -c` is allowed as an explicit `argv` on macOS and Linux.
- Linux, managed by root: every service runs in its own control group. Memory, CPU and process limits are enforced by Linux, and stop ends every process of the service, also detached ones.
- `--read-only`, `--writable`, `--hide`, `--umask`: isolation with bubblewrap on Linux.
- `--after-start`: a command after every start. `--every`: a repeating job that never overlaps itself. `bgrun job`: a command that runs once with a time limit, its exit code and full cleanup.
- `--all-users`: one list of the services of all accounts, and control by name.
- `bgrun --user <account> boot install` keeps the entry in root's crontab and starts the guard outside cron's process group.
- `--times` and `--since`: the time of every log line, with 7 days of history.
- Fix: `--restart` applies the settings given with it.
- Fix: `boot install` replaces a guard of an older bgrun version.
- Fix: a running service is no longer shown as stopped, and its PID no longer forgotten, when bgrun is called from a folder the account cannot enter.
- New status `unknown` when bgrun cannot find out, for example while Docker does not answer. The guard does not restart such a service.
- Isolation: the bgrun home is always hidden and cannot be moved away. Logs, env file and config file inside a writable folder are refused.
- Isolation: a `--hide` path that was removed after the first start no longer blocks a restart.
- Changed: a `.toml` config file is parsed and never run as code, also when it is a link to a script. `--user` ignores `bunfig.toml` and `.config.toml` in the home of the account.
- Fix: stop, restart and remove no longer fail with "Cannot prove ownership" while Linux is ending the service.
- Changed: `--memory-limit` (`memoryLimitMb`) is always a limit enforced by Linux. Where bgrun cannot apply it, the start is refused. `BGR_MEMORY_LIMIT` in the environment still lets the guard restart a service above a size.
- Changed: isolation is refused for services of root, which could act outside it.
- `--history` records when a service reaches its process limit.
- Fix: a start with `--after-start` returns as soon as that command has ended.
- Fix: `bgrun --home <path> job` and `bgrun --home <path> boot` no longer start a service with that name.
- Fix: on Linux, a child left by a crashed service is no longer taken for the service itself.
- Fix: a service that is removed and created again, or restarted by hand, no longer inherits the restart delay of the old one.
- Fix: on macOS, a shell left by a crashed service ends before the service starts again.
- Fix: on macOS, a process that ends while ports are read no longer hides the ports of all services.
- Kept: Windows port-inheritance fix.
