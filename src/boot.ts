import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { getInternalCliArgv } from './internal-command';
import { getProcessLockPath } from './operation-locks';
import { getBgrHome, getDatabasePath } from './paths';
import { SYSTEM_FOLDER } from './system-folder';

/** The one operating system entry of a bgrun home: it runs the boot script every minute. */
export type BootStatus = { installed: boolean; kind: 'crontab' | 'launchd'; script: string; entry: string };

export const shellQuote = (value: string) => `'${value.split(`'`).join(`'"'"'`)}'`;
const xml = (value: string) => value.split('&').join('&amp;').split('<').join('&lt;');
const scriptPath = () => join(getBgrHome(), 'boot.sh');
const label = () => `bgrun.${createHash('sha256').update(getBgrHome()).digest('hex').slice(0, 12)}`;
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${label()}.plist`);
const cronMarker = () => `# bgrun boot ${getBgrHome()}`;
const cronLine = () => `* * * * * /bin/sh ${shellQuote(scriptPath())} >/dev/null 2>&1 ${cronMarker()}`;

function command(argv: string[], input?: string) {
  const result = Bun.spawnSync(argv, {
    cwd: SYSTEM_FOLDER,
    stdin: input === undefined ? 'ignore' : Buffer.from(input),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString().trim() };
}

export function readCrontab(): string[] {
  const result = command(['crontab', '-l']);
  if (result.ok) return result.stdout.split('\n').filter((line, i, all) => line || i < all.length - 1);
  // Never treat an unreadable crontab as empty: writing it back would erase it.
  if (/no crontab/i.test(result.stderr)) return [];
  throw new Error(`Cannot read the crontab: ${result.stderr}`);
}

function writeCrontab(lines: string[]): void {
  const result = lines.length
    ? command(['crontab', '-'], `${lines.join('\n')}\n`)
    : command(['crontab', '-r']);
  if (!result.ok) throw new Error(`Cannot write the crontab: ${result.stderr}`);
}

/** Replace the line that ends with this marker, or remove it. Other lines stay as they are. */
export function replaceCronLine(marker: string, line: string | null): void {
  const lines = readCrontab();
  const next = [...lines.filter((item) => !item.endsWith(marker)), ...(line ? [line] : [])];
  if (next.join('\n') !== lines.join('\n')) writeCrontab(next);
}

export function printBootStatus(status: BootStatus, guard: { running: boolean; pid: number | null }): void {
  console.log(`boot entry  ${status.installed ? `installed (${status.kind})` : 'not installed'}`);
  if (status.installed) console.log(`            ${status.entry}`);
  console.log(`guard       ${guard.running ? `running, pid ${guard.pid}` : 'not running'}`);
}

function assertSupported(): void {
  if (process.platform !== 'linux' && process.platform !== 'darwin')
    throw new Error('bgrun boot supports Linux and macOS; on Windows use scripts/bgrun-startup.ps1');
}

/** Exits at once while the guard runs, so the minute check does not start Bun. */
const BY_ROOT = "# started by a line in root's crontab";

function bootScript(byRoot: boolean): string {
  const [bun, ...argv] = getInternalCliArgv(['--_ensure-guard']).map(shellQuote);
  return [
    '#!/bin/sh',
    ...(byRoot ? [BY_ROOT] : []),
    `export HOME=${shellQuote(homedir())}`,
    `export PATH=${shellQuote(process.env.PATH || '/usr/local/bin:/usr/bin:/bin')}`,
    `export BGRUN_HOME=${shellQuote(getBgrHome())}`,
    `export BGRUN_DB=${shellQuote(getDatabasePath())}`,
    `pid=$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' ${shellQuote(getProcessLockPath('bgr-guard'))} 2>/dev/null)`,
    'if [ -n "$pid" ] && ps -ww -o command= -p "$pid" 2>/dev/null | grep -qF -- "--_guard $BGRUN_HOME"; then exit 0; fi',
    'cd "$BGRUN_HOME" || exit 1',
    // An upgrade of Bun can remove the folder of the version that wrote this script.
    `bun=${bun}; [ -x "$bun" ] || bun=bun`,
    `exec "$bun" ${argv.join(' ')} >> "$BGRUN_HOME/boot.log" 2>&1`,
    '',
  ].join('\n');
}

/** True when the boot script brings back this home with this database. */
export function isBootInstalled(): boolean {
  try {
    return readFileSync(scriptPath(), 'utf8').includes(`export BGRUN_DB=${shellQuote(getDatabasePath())}\n`);
  } catch {
    return false;
  }
}

export function writeBootScript(byRoot = false): string {
  mkdirSync(getBgrHome(), { recursive: true, mode: 0o700 });
  writeFileSync(scriptPath(), bootScript(byRoot), { mode: 0o700 });
  return scriptPath();
}

export function bootStatus(): BootStatus {
  assertSupported();
  if (process.platform === 'darwin')
    return {
      installed: existsSync(plistPath()) && command(['launchctl', 'print', `gui/${process.getuid!()}/${label()}`]).ok,
      kind: 'launchd',
      script: scriptPath(),
      entry: plistPath(),
    };
  if (isBootInstalled() && readFileSync(scriptPath(), 'utf8').includes(BY_ROOT))
    return { installed: true, kind: 'crontab', script: scriptPath(), entry: BY_ROOT };
  return { installed: readCrontab().includes(cronLine()), kind: 'crontab', script: scriptPath(), entry: cronLine() };
}

export function installBoot(): BootStatus {
  assertSupported();
  const home = getBgrHome();
  if (/[%\n]/.test(home)) throw new Error(`The bgrun home '${home}' cannot be used in a boot entry`);
  const cli = getInternalCliArgv([])[1]!;
  if (/bunx-|[/]_npx[/]/.test(cli))
    throw new Error('bgrun runs from a temporary bunx or npx folder. Install it first: bun install -g bgrun');
  if (process.platform === 'linux') {
    writeBootScript();
    replaceCronLine(cronMarker(), cronLine());
    return bootStatus();
  }
  writeBootScript();
  mkdirSync(dirname(plistPath()), { recursive: true });
  writeFileSync(
    plistPath(),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label()}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>${xml(scriptPath())}</string></array>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>60</integer>
<key>AbandonProcessGroup</key><true/>
</dict></plist>
`,
  );
  const domain = `gui/${process.getuid!()}`;
  command(['launchctl', 'bootout', `${domain}/${label()}`]);
  const loaded = command(['launchctl', 'bootstrap', domain, plistPath()]);
  if (!loaded.ok) throw new Error(`launchctl could not load the boot entry: ${loaded.stderr}`);
  return bootStatus();
}

/** For an account whose boot entry is in root's crontab. */
export function dropOwnCronLine(): void {
  try {
    replaceCronLine(cronMarker(), null);
  } catch (error) {
    // An account that may not use cron has no line there.
    if (!/not allowed/i.test(String(error))) throw error;
  }
}

export function removeBoot(): BootStatus {
  assertSupported();
  if (process.platform === 'darwin') {
    command(['launchctl', 'bootout', `gui/${process.getuid!()}/${label()}`]);
    rmSync(plistPath(), { force: true });
  } else {
    dropOwnCronLine();
  }
  rmSync(scriptPath(), { force: true });
  return bootStatus();
}
