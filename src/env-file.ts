import { readFileSync, statSync } from 'node:fs';

/** KEY=VALUE lines as in a systemd EnvironmentFile: # and ; comments, optional quotes, no expansion. */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^export +/, '');
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const at = line.indexOf('=');
    const key = line.slice(0, at).trim();
    if (at <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const value = line.slice(at + 1).trim();
    const quote = value[0];
    env[key] =
      value.length > 1 && (quote === '"' || quote === `'`) && value.endsWith(quote)
        ? value.slice(1, -1)
        : value;
  }
  return env;
}

/** Values go only to the started process: bgrun stores the path, never the contents. */
export function readPrivateEnvFile(path: string): Record<string, string> {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    throw new Error(`Environment file '${path}' not found or not readable`);
  }
  if (process.platform !== 'win32' && mode & 0o004)
    throw new Error(`Environment file '${path}' is readable by every user. Run: chmod 600 '${path}'`);
  try {
    return parseEnvFile(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`Environment file '${path}' is not readable by this user`);
  }
}
