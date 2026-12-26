# Move the Mac board to bgrun 4.3.0

Use this once, **inside the next scheduled rollout**, after it holds new turns and confirms zero active turns. Run from the external rollout process, never a board chat. This replaces no other service and does not restart the shared guard.

The global 3.12.26 launcher wrote a PID without a birth ID. Version 4.3.0 cannot safely stop that registration. Use 4.3.1 for the first stop only. The two installed copies end on 4.3.0.

## Before the normal start step

Confirm there is one board on port 5197. Stop here if its PID, command, folder or log files differ from the registration, or if another rollout is in progress. Save the two package manifests and lockfiles before changing them.

```bash
set -eu
export PATH="/opt/homebrew/bin:$HOME/.local/bin:$HOME/.bun/bin:/usr/bin:/bin:/usr/sbin:/sbin"
unset BGRUN_DB DB_NAME
export BGRUN_HOME="$HOME/.bgr"
G="$HOME/.bun/install/global"
B="$HOME/.bun/bin/bgrun"
R="$HOME/apetown-master4-runtime"
D=$(mktemp -d)
echo "Upgrade files: $D"
mkdir "$D/user" "$D/global" "$D/bridge"
cp "$HOME/package.json" "$HOME/bun.lock" "$D/user/"
cp "$G/package.json" "$G/bun.lockb" "$D/global/"
old_bgr=$(readlink "$HOME/.bun/bin/bgr")
(cd "$D/bridge" && echo '{}' > package.json && bun add --exact --ignore-scripts bgrun@4.3.1)
bridge="$D/bridge/node_modules/.bin/bgrun"
"$bridge" --version
old_pid=$(lsof -nP -tiTCP:5197 -sTCP:LISTEN | sort -u)
ps -p "$old_pid" -o pid,lstart,command
lsof -a -p "$old_pid" -d cwd,1,2
sqlite3 -readonly "$BGRUN_HOME/bgrun.sqlite" \
  "select pid,workdir,command,stdout_path,stderr_path from process where name='arpeh-board'"
```

After matching the PID and paths, in the same external shell:

```bash
(cd "$HOME" && bun add --exact --ignore-scripts bgrun@4.3.0)
(cd "$G" && bun add -g --exact --ignore-scripts bgrun@4.3.0)
# Bun also links bgr, a different package on this Mac. Keep its original target.
ln -sfn "$old_bgr" "$HOME/.bun/bin/bgr"
"$B" --version
(cd "$HOME" && bun -e 'if (require("./node_modules/bgrun/package.json").version !== "4.3.0") throw Error("wrong SDK")')
kill -0 "$old_pid"
curl -fsS http://127.0.0.1:5197/health
```

## One planned restart

The old watcher can take a few seconds to notice `--guard-off`. If it remains, re-enable the guard and abort. Do not kill it manually. The shared guard also watches other projects; never stop it or use a bulk command.

```bash
curl -fsS http://127.0.0.1:5197/api/board/running-turns | \
  bun -e 'if (JSON.parse(await Bun.stdin.text()).turns.length !== 0) process.exit(1)'
test "$(lsof -nP -tiTCP:5197 -sTCP:LISTEN | sort -u)" = "$old_pid"
"$B" arpeh-board --guard-off
sleep 7
if pgrep -f -- '--_watch-process arpeh-board$' >/dev/null || ! "$bridge" --stop arpeh-board; then
  "$B" arpeh-board --guard
  exit 1
fi
/bin/sh -e "$R/board-bgrun-start.sh"
```

That last line **is** the normal launch. Do not run it again. Have the rollout verify a new PID on port 5197, a successful health and chat request, and release the hold. Confirm the board is guarded and both log files still contain the earlier output. Remove the temporary upgrade directory after verification.

If installation fails **before the stop**, keep the board running. Restore the backed-up manifests and locks, reinstall each with its original lock using `bun install --frozen-lockfile --ignore-scripts`, restore the two global links to their original targets (`bgrun` pointed to `../install/global/node_modules/bgrun/dist/index.js`), and release the rollout hold. If the start fails **after the stop**, inspect the board error log and port first. Only retry the normal launch after confirming that no board is running. Never force a second launch to resolve an ownership error.
