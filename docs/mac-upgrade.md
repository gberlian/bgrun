# Move the Mac board to bgrun 4.3.2

The board's next release runs this **instead of** `board-bgrun-start.sh`, while it holds new turns:

```bash
/bin/sh "$HOME/Projects/bgrun/tools/mac-upgrade.sh"
```

| Situation | Result |
|---|---|
| An agent is replying | Changes nothing, exit 1 |
| First run | Installs 4.3.2, restarts the board once, installs bgrun's login entry, retires the board's own |
| A step up to the board's start fails | Puts the old bgrun back and starts the board as before |
| Later runs | Only the normal start |

Other services keep running; only the shared guard is replaced.

## Check afterwards

```bash
bgrun --version        # 4.3.2
bgrun boot status      # installed, guard running
ls ~/Library/LaunchAgents | grep -E 'bgrun|apetown'
```

Expected: one `bgrun.….plist`, and `xyz.arpeh.apetown-board.plist.moved-to-bgrun`.

## Undo the login entry

```bash
bgrun boot remove
cd ~/Library/LaunchAgents
mv xyz.arpeh.apetown-board.plist.moved-to-bgrun xyz.arpeh.apetown-board.plist
```

The board's entry then works from the next login. Loading it by hand restarts the board.

## The script

![[../tools/mac-upgrade.sh#L1-L73]]
