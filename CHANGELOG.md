# Changelog

## 4.3.0
- Fix: services start on macOS (process identity check no longer relies on /proc).
- Recovered from npm 4.1.3 and 4.2.0: host memory, managed commands, resource snapshots, port discovery.
- SDK: `group` start option (kept across restarts, `list({group})`), `adopt({name, pid, command?})` for an already-running process, failed starts report the exit code and last error lines, `stop` ends the whole process tree on macOS and Linux.
- One guard per bgrun home replaces the separate watcher of each service. Crash restarts wait 1 s, 2 s, 4 s … up to 5 minutes.
- `bgrun boot install|status|remove`: one crontab line (Linux) or launchd agent (macOS) brings the guard and guarded services back after a reboot or a killed guard.
- `--env-file`, `--memory-limit`, `--stop-timeout`, `--group`, `--history`, and the same options in the SDK.
- `--user` runs a command as another Linux user; `--host` runs it on another machine over SSH. SDK: `createBgrun({ host, user })`.
- Stop waits for a clean exit (10 s by default) before killing, and leaves other bgrun services in the process tree running.
- Changed: guarded services no longer inherit the variables of the shell that started them.
- Changed: the bgrun home and database are readable only by their user.
- Fix: looking at a crashed guarded service no longer keeps the guard from restarting it.
- Fix: ports, CPU and memory of a service include the processes it starts, such as the server behind `bun run start`.
- Kept: Windows port-inheritance fix.
