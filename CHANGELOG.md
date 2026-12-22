# Changelog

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
- Kept: Windows port-inheritance fix.
