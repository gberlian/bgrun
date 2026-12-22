var migration = "Use explicit argv (-- <executable> <args>), configured env, or an executable script entrypoint; shells are not implicit.";
export function validateManagedArgv(argv: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  if (!argv.length || argv.some((arg) => typeof arg !== "string" || arg.includes("\x00")) || !argv[0])
    throw new Error("Managed argv must start with a nonempty executable and contain no NUL bytes");
  const executable = argv[0].replace(/\\/g, "/").split("/").pop()!.toLowerCase();
  if (platform === "win32" && (["cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe"].includes(executable) || /\.(cmd|bat)$/.test(executable)))
    throw new Error(`Detached Windows shell/batch launches are unsupported because descendant logs may be lost. ${migration}`);
  if (platform !== "win32" && ["sh", "bash", "zsh", "dash"].includes(executable) && argv.slice(1).some((arg) => arg === "-c" || arg === "-lc"))
    throw new Error(`Managed shell -c launches are unsupported. ${migration}`);
  return [...argv];
}
export function parseManagedCommand(command: string, platform: NodeJS.Platform = process.platform): string[] {
  const args: string[] = [];
  let word = "", quote: string | null = null, started = false;
  const error = (reason: string): never => {
    throw new Error(`Unsupported managed command (${reason}). ${migration}`);
  };
  const finish = () => {
    if (started)
      args.push(word);
    word = "";
    started = false;
  };
  for (let i = 0;i < command.length; i++) {
    const char = command[i];
    if (!quote && /\s/.test(char)) {
      finish();
      continue;
    }
    if (char === "\\" && quote === '"') {
      let run = 1;
      while (command[i + run] === "\\")
        run++;
      if (command[i + run] === '"') {
        word += "\\".repeat(Math.floor(run / 2));
        if (run % 2)
          word += '"';
        else
          quote = null;
        started = true;
        i += run;
      } else {
        word += "\\".repeat(run);
        started = true;
        i += run - 1;
      }
      continue;
    }
    if (char === "\\" && !quote) {
      const next = command[i + 1];
      if (next && /[\s'"&|<>;`$*?]/.test(next)) {
        word += next;
        started = true;
        i++;
        continue;
      }
    }
    if (quote) {
      if (char === quote)
        quote = null;
      else
        word += char;
      started = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (/[&|<>;`]/.test(char))
      error(`shell operator ${char}`);
    if (char === "$" && /[({A-Za-z_0-9]/.test(command[i + 1] ?? ""))
      error("variable/substitution expansion");
    if (platform === "win32" && char === "%" && /^%[^%\s]+%/.test(command.slice(i)))
      error("Windows %variable% expansion");
    if (/[?*]/.test(char))
      error("unquoted glob");
    word += char;
    started = true;
  }
  if (quote)
    error("unclosed quote");
  finish();
  if (/^[A-Za-z_][\w]*=/.test(args[0] ?? ""))
    error("environment assignment prefix");
  if (platform === "win32" && ["echo", "set", "cd", "dir", "copy", "del", "start", "call", "type"].includes((args[0] ?? "").toLowerCase()))
    error("Windows shell built-in");
  return validateManagedArgv(args, platform);
}

