import type { ServiceSettings } from './service-settings';

export interface CommandOptions {
  remoteName?: string;
  command?: string;
  directory?: string;
  env?: Record<string, string>;
  configPath?: string;
  action?: string;
  name?: string;
  force?: boolean;
  fetch?: boolean;
  logsDir?: string;
  stdout?: string;
  stderr?: string;
  dbPath?: string;
  argv?: string[];
  parent?: string | null;
  detached?: boolean;
  settings?: ServiceSettings;
  /** Do nothing unless the registered PID is still this one. */
  expectedPid?: number;
}
