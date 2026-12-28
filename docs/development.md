# Developing bgrun

## Source map

| Part | Files |
|---|---|
| Command line | `src/index.ts`, `src/commands/` |
| SDK | `src/api.ts` (exports), `src/sdk.ts` |
| Saved options | `src/service-settings.ts`, `src/env-file.ts`, `src/config.ts` |
| Database | `src/db.ts` |
| Start | `src/commands/run.ts`, `src/launch.ts`, `src/process-spawn.ts` |
| Stop | `src/commands/cleanup.ts`, `src/process-tree.ts` |
| Limits | `src/service-group.ts`, `src/memory-order.ts` |
| One-time jobs | `src/job.ts` |
| Approved services of an isolated one | `src/control.ts` (inside), `src/control-server.ts`, `src/caller.ts` (guard) |
| Proof that a PID is the service | `src/platform.ts`, `src/process-identity.ts`, `src/service-owner.ts` |
| Take over and release | `src/adoption.ts` |
| Guard and boot | `src/guard-service.ts`, `src/guard-policy.ts`, `src/boot.ts` |
| Other accounts and machines | `src/accounts.ts`, `src/forward.ts`, `src/rpc.ts` |
| Logs | `src/log-io.ts`, `src/log-times.ts`, `src/log-rotation.ts` |
| Dashboard | `src/server.ts`, `dashboard/` |

## Rules the code must keep

- Never signal a process unless its birth identity and ownership are proven. A matching command or folder is not proof.
- Never show a status that could not be read as `stopped`; it is `unknown`.
- Refuse the start when a requested limit or isolation cannot be applied.
- Change a service only while holding its operation lock.
- Until a start is verified and saved, end the new process if anything fails.
- Keep `src/sdk.ts` and `src/control.ts` at these paths and in the npm package: the Arpeh board loads them there, because an install from GitHub has no `dist`.
- Never generate a systemd unit. The boot entry is one crontab line or launchd agent.

## Add an option

1. `src/service-settings.ts`: the field in `ServiceOptions`, its key in `SETTING_KEYS`, and in `LAUNCH_KEYS` when only a new start can apply it.
2. `src/index.ts`: the flag, its help line and `serviceOptions`.
3. A test that it survives a restart and a guard recovery, and a refusal test where a system cannot apply it.
4. `README.md`: flag, SDK field and macOS support. Then send the commit to the skills project, which updates the skill.

## Build and test

```bash
bun install --frozen-lockfile   # also builds dist
bunx tsc --noEmit -p tsconfig.build.json
bun run build
bun test                        # full suite: on Linux and macOS before every push
```

Tests for limits and accounts need Linux, root, cron and two throwaway accounts. GitHub runs them on every push; do not run them on a server in use:

```bash
BGRUN_TEST_ACCOUNTS=one,two bun test tests/accounts.test.ts
```

## Release

Raise `version` in `package.json` and push to master. When the tests pass on GitHub and npm does not have that version, GitHub publishes it, installs it from npm in an empty folder and starts it. Never publish by hand or store an npm token.

![[../.github/workflows/release.yml]]

## How it works

![[how-it-works.md]]
