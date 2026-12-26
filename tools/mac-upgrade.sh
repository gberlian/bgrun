#!/bin/sh
# Starts the Mac board and, the first time, moves this Mac to the bgrun version below: one login entry
# of bgrun then starts every guarded service, and the board's own login entry is retired.
# The board's release runs this instead of board-bgrun-start.sh, while it holds new turns.
# If the upgrade fails, the old bgrun is put back and the board starts as before.
set -u
VERSION=${BGRUN_VERSION:-4.3.2}
NAME=${BOARD_NAME:-arpeh-board}
START=${BOARD_START:-$HOME/apetown-master4-runtime/board-bgrun-start.sh}
URL=${BOARD_URL:-http://127.0.0.1:5197}
ENTRY=${BOARD_ENTRY:-xyz.arpeh.apetown-board}
PLIST=$HOME/Library/LaunchAgents/$ENTRY.plist
GLOBAL=$HOME/.bun/install/global
BIN=$HOME/.bun/bin
export PATH="/opt/homebrew/bin:$HOME/.local/bin:$BIN:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
unset BGRUN_HOME BGRUN_DB DB_NAME BUN_INSTALL

ordinary_start() { /bin/sh -e "$START"; }

# The board's own entry is retired last, so without it the upgrade is complete.
if [ ! -e "$PLIST" ]; then ordinary_start; exit $?; fi

curl -fsS -m 10 "$URL/api/board/running-turns" | grep -q '"turns":\[\]' || { echo 'Agents are replying, or the board gives no answer. Nothing was changed.'; exit 1; }

SAVE=$(mktemp -d "$HOME/.bgr/before-upgrade.XXXXXX") || exit 1
old_bgr=$(readlink "$BIN/bgr")
old_bgrun=$(readlink "$BIN/bgrun")
version() { grep -m1 '"version"' "$1/node_modules/bgrun/package.json" | tr -dc '0-9.'; }
keep() {
  mkdir "$SAVE/$2" && cp -Rp "$1/node_modules/bgrun" "$SAVE/$2/bgrun" || return 1
  for f in package.json bun.lock bun.lockb; do if [ -f "$1/$f" ]; then cp -p "$1/$f" "$SAVE/$2/$f" || return 1; fi; done
}
put_back() {
  rm -rf "$1/node_modules/bgrun"; cp -Rp "$SAVE/$2/bgrun" "$1/node_modules/bgrun"
  for f in package.json bun.lock bun.lockb; do rm -f "$1/$f"; if [ -f "$SAVE/$2/$f" ]; then cp -p "$SAVE/$2/$f" "$1/$f"; fi; done
}
links() { if [ -n "$old_bgr" ]; then ln -sfn "$old_bgr" "$BIN/bgr"; fi; }
give_up() {
  echo "NOT UPGRADED: $1. Starting the board with the old bgrun."
  put_back "$HOME" home; put_back "$GLOBAL" global; links; ln -sfn "$old_bgrun" "$BIN/bgrun"
  ordinary_start; exit $?
}
keep "$HOME" home && keep "$GLOBAL" global || { echo 'NOT UPGRADED: no copy of the old bgrun could be made.'; ordinary_start; exit $?; }

(cd "$HOME" && bun add --exact --ignore-scripts "bgrun@$VERSION") || give_up 'the new version could not be installed'
(cd / && bun add -g --exact --ignore-scripts "bgrun@$VERSION") || give_up 'the new command could not be installed'
links # Bun also relinks bgr, another package.
[ "$(version "$HOME")" = "$VERSION" ] && [ "$(version "$GLOBAL")" = "$VERSION" ] && "$BIN/bgrun" --version | grep -qF "$VERSION" || give_up 'the new version does not run'

# The separate watcher of the old version ends by itself once the board is not guarded.
"$BIN/bgrun" "$NAME" --guard-off || give_up 'the old watcher could not be switched off'
i=0
while pgrep -f -- "--_watch-process $NAME\$" > /dev/null; do
  i=$((i + 1)); [ $i -le 30 ] || give_up 'the old watcher did not end'
  sleep 1
done
"$BIN/bgrun" --stop "$NAME" || give_up 'the running board could not be stopped'
ordinary_start || give_up 'the board did not start'
i=0
until curl -fsS -m 5 -o /dev/null "$URL/health"; do
  i=$((i + 1)); [ $i -le 60 ] || { echo 'The board does not answer. Its own login entry stays.'; exit 1; }
  sleep 1
done

# Replaces the shared guard; services keep running.
if "$BIN/bgrun" boot install && "$BIN/bgrun" boot status | grep -q '^boot entry  installed'; then
  launchctl bootout "gui/$(id -u)/$ENTRY"
  mv "$PLIST" "$PLIST.moved-to-bgrun"
  echo "UPGRADED to bgrun $VERSION. Old files: $SAVE"
else
  "$BIN/bgrun" boot remove
  echo "bgrun $VERSION runs, but its login entry could not be installed. The board's own entry stays."
fi
