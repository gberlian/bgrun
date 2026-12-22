import { getHistoryByEvent, getProcess, getRecentHistoryByEvents, removeProcessByName, retryDatabaseOperation } from './db';
import { ensureGuard } from './guard-service';
import { historyRowToGuardEvent } from './history-events';
import { inspectManagedProcess, terminateProcess } from './platform';
import { getWatcherProcessName, isInternalProcessName, parseEnvString } from './utils';

/** Make sure the guard runs when this service asks for it. */
export async function ensureProcessWatcher(targetName: string): Promise<void> {
  if (!targetName || isInternalProcessName(targetName)) return;
  const proc = getProcess(targetName);
  if (proc && parseEnvString(proc.env).BGR_KEEP_ALIVE === 'true') await ensureGuard();
}

/** End the separate watcher that bgrun before 4.3.0 ran for each service. */
export async function stopProcessWatcher(targetName: string): Promise<void> {
  const watcher = getProcess(getWatcherProcessName(targetName));
  if (!watcher) return;
  const state = await inspectManagedProcess(watcher.pid, watcher.name, watcher.start_identity, watcher.command);
  if (state === 'alive') await terminateProcess(watcher.pid, true, watcher.start_identity || undefined);
  await retryDatabaseOperation(() => removeProcessByName(watcher.name));
}

export async function syncProcessWatcher(targetName: string, env: Record<string, string>): Promise<void> {
  if (!targetName || isInternalProcessName(targetName)) return;
  if (env.BGR_KEEP_ALIVE === 'true') await ensureGuard();
  else await stopProcessWatcher(targetName);
}

export function getGuardRestartCounts() {
  const counts = new Map<string, number>();
  for (const entry of getHistoryByEvent('guard_restart')) {
    counts.set(entry.process_name, (counts.get(entry.process_name) || 0) + 1);
  }
  return counts;
}

export function getRecentGuardEvents(limit = 100) {
  return getRecentHistoryByEvents(['guard_restart', 'guard_restart_failed'], limit).map(historyRowToGuardEvent);
}
