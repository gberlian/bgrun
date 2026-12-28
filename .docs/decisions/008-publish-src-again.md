# 008: Publish src again

## Problem
The Arpeh board loads `src/sdk.ts` and `src/control.ts` from the installed package, because an install from GitHub has no `dist`. The npm package had no `src`, so the same code failed there.

| Option | Result |
|---|---|
| Publish `src` without tests | Works from npm and GitHub; the download grows from 0.62 to 0.72 MB |
| Change the board to `import "bgrun"` | Fails with an install from GitHub, which the board uses today |
| Commit `dist` | Built files can differ from their source |

## Decision
Publish `src` without tests. `import "bgrun"` still loads `dist`.
