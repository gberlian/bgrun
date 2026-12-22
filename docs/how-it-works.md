# How bgrun works

```mermaid
flowchart LR
  CLI[command line] --> RUN[start, stop, restart]
  SDK[createBgrun] --> RUN
  SSH[--host / --user] --> CLI
  RUN --> DB[(home/bgrun.sqlite)]
  RUN --> P[service + its logs]
  BOOT[crontab line or launchd agent] --> G[guard]
  G --> DB
  G --> RUN
```

## The SDK

![[../src/sdk.ts#Bgrun]]

![[../src/sdk.ts#StartOptions]]

![[../src/service-settings.ts#ServiceOptions]]

## What is stored

![[../src/db.ts#ProcessSchema]]

![[../src/db.ts#HistorySchema]]

## Start and restart

![[../src/commands/run.ts#prepareService]]

![[../src/commands/run.ts#runProcess]]

Private environment file:

![[../src/env-file.ts#readPrivateEnvFile]]

What a guarded service inherits:

![[../src/service-settings.ts#cleanEnvironment]]

## Take over a running service, and release it

![[../src/adoption.ts#AdoptOptions]]

![[../src/adoption.ts#ProcessProof]]

![[../src/adoption.ts#adoptProcess]]

![[../src/adoption.ts#releaseProcess]]

## Stop

![[../src/commands/cleanup.ts#stopProcess]]

![[../src/process-tree.ts#endProcessTree]]

## Proving that a PID is the service

![[../src/platform.ts#inspectManagedProcess]]

![[../src/process-identity.ts#getProcessBirthId]]

![[../src/service-owner.ts#serviceOwnerId]]

![[../src/platform.ts#findManagedProcessPid]]

## Ports and memory of a service

![[../src/platform.ts#getManagedTrees]]

![[../src/platform.ts#getManagedListenerSnapshot]]

![[../src/resource-monitor.ts#sampleManagedResources]]

## The guard and the boot entry

![[services/guard.md]]

## Another user, another machine

![[../src/forward.ts#userArgv]]

![[../src/forward.ts#sshArgv]]

![[../src/rpc.ts#createRpcClient]]

![[../src/rpc.ts#serveRpc]]
