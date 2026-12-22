import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { getInternalCliArgv } from './internal-command';
import { getProcessLockPath } from './operation-locks';
import { getBgrHome, getDatabasePath } from './paths';

/** The one operating system entry of a bgrun home: it runs the boot script every minute. */
export type BootStatus = { installed: boolean; kind: 'crontab' | 'launchd'; script: string; entry: string };

const quote = (value: string) => `'${value.split(`'`).join(`'"'"'`)}'`;
const xml = (value: string) => value.split('&').join('&amp;').split('<').join('&lt;');
const scriptPath = () => join(getBgrHome(), 'boot.sh');
const label = () => `bgrun.${createHash('sha256').update(getBgrHome()).digest('hex').slice(0, 12)}`;
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${label()}.plist`);
const cronMarker = () => `# bgrun boot ${getBgrHome()}`;
const cronLine = () => `* * * * * /bin/sh ${quote(scriptPath())} >/dev/null 2>&1 ${cronMarker()}`;

function command(argv: string[], input?: string) {
  const result = Bun.spawnSync(argv, {
    stdin: input === undefined ? 'ignore' : Buffer.from(input),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString().trim() };
}

function readCrontab(): string[] {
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

function assertSupported(): void {
  if (process.platform !== 'linux' && process.platform !== 'darwin')
    throw new Error('bgrun boot supports Linux and macOS; on Windows use scripts/bgrun-startup.ps1');
}

/** Exits at once while the guard runs, so the minute check does not start Bun. */
function bootScript(): string {
  const argv = getInternalCliArgv(['--_ensure-guard']).map(quote).join(' ');
  return [
    '#!/bin/sh',
    `export HOME=${quote(homedir())}`,
    `export PATH=${quote(process.env.PATH || '/usr/local/bin:/usr/bin:/bin')}`,
    `export BGRUN_HOME=${quote(getBgrHome())}`,
    `export BGRUN_DB=${quote(getDatabasePath())}`,
    `pid=$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' ${quote(getProcessLockPath('bgr-guard'))} 2>/dev/null)`,
    'if [ -n "$pid" ] && ps -ww -o command= -p "$pid" 2>/dev/null | grep -qF -- "--_guard $BGRUN_HOME"; then exit 0; fi',
    'cd "$BGRUN_HOME" || exit 1',
    `exec ${argv} >> "$BGRUN_HOME/boot.log" 2>&1`,
    '',
  ].join('\n');
}

/** True when the boot script brings back this home with this database. */
export function isBootInstalled(): boolean {
  try {
    return readFileSync(scriptPath(), 'utf8').includes(`export BGRUN_DB=${quote(getDatabasePath())}\n`);
  } catch {
    return false;
  }
}

export function writeBootScript(): string {
  mkdirSync(getBgrHome(), { recursive: true, mode: 0o700 });
  writeFileSync(scriptPath(), bootScript(), { mode: 0o700 });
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
    const lines = readCrontab().filter((line) => !line.endsWith(cronMarker()));
    writeBootScript();
    writeCrontab([...lines, cronLine()]);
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

export function removeBoot(): BootStatus {
  assertSupported();
  if (process.platform === 'darwin') {
    command(['launchctl', 'bootout', `gui/${process.getuid!()}/${label()}`]);
    rmSync(plistPath(), { force: true });
  } else {
    const lines = readCrontab();
    const kept = lines.filter((line) => !line.endsWith(cronMarker()));
    if (kept.length !== lines.length) writeCrontab(kept);
  }
  rmSync(scriptPath(), { force: true });
  return bootStatus();
}
