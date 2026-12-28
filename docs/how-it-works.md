# How bgrun works

```mermaid
flowchart LR
  CLI[command line] --> RUN[start, stop, restart]
  SDK[createBgrun] --> RUN
  SSH[--host / --user / --all-users] --> CLI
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

## A mistyped command

![[../src/unknown-command.ts#COMMAND_WORDS]]

![[../src/unknown-command.ts#unknownCommand]]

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

## Limits, isolation and repeating

![[../src/launch.ts#serviceArgv]]

![[../src/launch.ts#enterArgv]]

![[../src/launch.ts#assertLaunchable]]

![[../src/service-group.ts#assertLimits]]

![[../src/launch.ts#assertOutOfReach]]

![[../src/launch.ts#sandboxArgv]]

![[../src/launch.ts#repeatArgv]]

![[../src/launch.ts#runAfterStart]]

## Approved services for an isolated service

![[../src/launch.ts#assertControl]]

![[../src/service-settings.ts#assertControlGuarded]]

![[../src/control.ts#controlSocket]]

![[../src/control.ts#createServiceControl]]

![[../src/control.ts#ServiceControl]]

![[../src/control.ts#ControlledService]]

![[../src/service-group.ts#createServiceGroup]]

![[../src/service-group.ts#applyLimits]]

## A job that runs once

![[../src/job.ts#runJob]]

## Take over a running service, and release it

![[../src/adoption.ts#AdoptOptions]]

![[../src/adoption.ts#ProcessProof]]

![[../src/adoption.ts#adoptProcess]]

![[../src/adoption.ts#releaseProcess]]

## Stop

![[../src/commands/cleanup.ts#stopProcess]]

![[../src/process-tree.ts#endProcessTree]]

![[../src/process-tree.ts#endGroup]]

## Proving that a PID is the service

![[../src/platform.ts#inspectManagedProcess]]

![[../src/platform.ts#isExiting]]

![[../src/platform.ts#inspectOnce]]

![[../src/platform.ts#proveUnmarkedProcess]]

![[../src/platform.ts#legacyBirthId]]

![[../src/db.ts#lastStartedPid]]

![[../src/process-tree.ts#endLeftovers]]

![[../src/process-identity.ts#getProcessBirthId]]

![[../src/service-owner.ts#serviceOwnerId]]

![[../src/platform.ts#findManagedProcessPid]]

## Running, stopped or unknown

![[../src/process-snapshot.ts#inspectManagedProcessSnapshots]]

![[../src/platform.ts#processState]]

![[../src/platform.ts#processOutput]]

![[../src/system-folder.ts#SYSTEM_FOLDER]]

## Ports and memory of a service

![[../src/platform.ts#getManagedTrees]]

![[../src/platform.ts#getManagedListenerSnapshot]]

![[../src/resource-monitor.ts#sampleManagedResources]]

## Writing while another bgrun process writes

![[../src/db.ts#getDb]]

![[../src/db.ts#writeTransaction]]

## The guard and the boot entry

![[services/guard.md]]

## Another user, another machine

![[../src/forward.ts#forwardCommand]]

![[../src/accounts.ts#userArgv]]

![[../src/accounts.ts#accountArgv]]

![[../src/cli-home.ts#enterStartFolder]]

![[../src/service-group.ts#ACCOUNT_GROUP_SETUP]]

![[../src/accounts.ts#createAccountsClient]]

![[../src/forward.ts#sshArgv]]

![[../src/rpc.ts#createRpcClient]]

![[../src/rpc.ts#serveRpc]]
