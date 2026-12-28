# Guard

## Loop

![[../../src/guard-service.ts#runGuard]]

## One service

![[../../src/guard-service.ts#isAlive]]

![[../../src/guard-service.ts#checkService]]

![[../../src/guard-service.ts#noteProcessLimit]]

## Programs that end alone when memory runs out

![[../../src/guard-service.ts#watchPrograms]]

![[../../src/guard-service.ts#killsNoted]]

![[../../src/memory-order.ts#programScores]]

![[../../src/memory-order.ts#mainPids]]

![[../../src/memory-order.ts#orderPrograms]]

## Warning in the list

![[../../src/guard-policy.ts#serviceWarnings]]

![[../../src/guard-service.ts#restartService]]

## Requests of an isolated service

![[../../src/control-server.ts#serveControls]]

![[../../src/control-server.ts#open]]

![[../../src/caller.ts#callerReader]]

![[../../src/control-server.ts#requireMainProgram]]

![[../../src/caller.ts#isMainProgram]]

![[../../src/caller.ts#isRegisteredRunning]]

![[../../src/process-tree.ts#isFirstInside]]

![[../../src/caller.ts#canTakeOver]]

![[../../src/control-server.ts#answer]]

## Delay after a crash

![[../../src/guard-policy.ts#getGuardBackoffMs]]

## Starting the guard

![[../../src/guard-service.ts#ensureGuard]]

## Boot entry

![[../../src/boot.ts#bootScript]]

![[../../src/boot.ts#installBoot]]

![[../../src/boot.ts#removeBoot]]

An account that root manages has its entry in root's crontab:

![[../../src/accounts.ts#accountBoot]]

![[../../src/accounts.ts#leaveCronGroup]]

## Log rotation

![[../../src/log-rotation.ts#rotateLogFile]]

![[../../src/log-times.ts#archiveLogStart]]

![[../../src/log-times.ts#pruneArchives]]

## Time of each log line

![[../../src/log-times.ts#noteLogGrowth]]

![[../../src/log-times.ts#readTimedLog]]
