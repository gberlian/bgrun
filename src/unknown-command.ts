import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { joinCommandArgs } from "./cli-helpers";

/** Words people type as a bgrun command, with the option that does it. Some are also system programs: kill, log, install. */
const COMMAND_WORDS: Record<string, string> = {
  stop: "--stop", kill: "--stop", start: "--restart", restart: "--restart", reload: "--restart",
  log: "--logs", logs: "--logs", tail: "--tail", delete: "--delete", remove: "--delete", rm: "--delete",
  history: "--history", guard: "--guard", status: "", info: "", show: "",
  list: "", ls: "", ps: "", top: "", boot: "", job: "", install: "", help: "", version: "",
};

/** Why these bare words are not started as a service, or null when the first one is a program. */
export function unknownCommand(words: string[], directory: string): string | null {
  const [first = "", second] = words;
  const option = Object.hasOwn(COMMAND_WORDS, first.toLowerCase()) ? COMMAND_WORDS[first.toLowerCase()] : undefined;
  const isProgram = /[\\/]/.test(first) ? existsSync(resolve(directory, first)) : Boolean(Bun.which(first));
  if (option === undefined && isProgram) return null;
  const hint = option && second ? ` Did you mean: bgrun ${second} ${option}` : " See bgrun --help.";
  return `Unknown command '${words.join(" ")}'. Nothing was started.${hint}\nTo run a program as a service: bgrun -- ${joinCommandArgs(words)}`;
}
