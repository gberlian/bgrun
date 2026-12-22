# Changelog

## 4.3.0
- Fix: services start on macOS (process identity check no longer relies on /proc).
- Recovered from npm 4.1.3 and 4.2.0: host memory, managed commands, resource snapshots, port discovery.
- SDK: `group` start option (kept across restarts, `list({group})`), `adopt({name, pid, command?})` for an already-running process, failed starts report the exit code and last error lines, `stop` ends the whole process tree on macOS and Linux.
- Kept: Windows port-inheritance fix.
