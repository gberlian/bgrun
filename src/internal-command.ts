import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Argv that runs this same CLI (source in dev, built file when installed). */
export function getInternalCliArgv(args: string[]): string[] {
  const source = fileURLToPath(new URL("./index.ts", import.meta.url));
  const built = fileURLToPath(new URL("./index.js", import.meta.url));
  return [process.execPath, existsSync(source) ? source : built, ...args];
}

export function resolveInternalBgrunCommand(command: string): string {
  const trimmed = command.trim();
  if (/^bgrun\s+--_(?:serve|watch-process)(?:\s|$)/i.test(trimmed)) {
    return `bunx ${trimmed}`;
  }
  if (/^bgr\s+--_(?:serve|watch-process)(?:\s|$)/i.test(trimmed)) {
    return `bunx bgrun${trimmed.slice(3)}`;
  }
  return command;
}
