function formatEnvKey(key: string): string {
  return key.toUpperCase().replace(/\./g, "_");
}

function flattenConfig(obj: any, prefix = ""): Record<string, string> {
  return Object.keys(obj).reduce((acc: Record<string, string>, key: string) => {
    const value = obj[key];
    const newPrefix = prefix ? `${prefix}.${key}` : key;

    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        const indexedPrefix = `${newPrefix}.${index}`;
        if (typeof item === "object" && item !== null) {
          Object.assign(acc, flattenConfig(item, indexedPrefix));
        } else {
          acc[formatEnvKey(indexedPrefix)] = String(item);
        }
      });
    } else if (typeof value === "object" && value !== null) {
      Object.assign(acc, flattenConfig(value, newPrefix));
    } else {
      acc[formatEnvKey(newPrefix)] = String(value);
    }
    return acc;
  }, {});
}

export async function parseConfigFile(
  configPath: string,
): Promise<Record<string, string>> {
  // Parsed, never imported: an import runs code when the file is a link to a script.
  if (configPath.endsWith(".toml")) return flattenConfig(Bun.TOML.parse(await Bun.file(configPath).text()));
  // Only a file named with --config gets here, such as prod.config.ts. The time avoids the import cache.
  return flattenConfig((await import(`${configPath}?t=${Date.now()}`)).default);
}

export async function loadConfigEnv(
  directory: string,
  configPath = ".config.toml",
): Promise<{
  configEnv: Record<string, string>;
  fullConfigPath: string;
  exists: boolean;
}> {
  const { join } = await import("path");
  const fullConfigPath = join(directory, configPath);

  if (!(await Bun.file(fullConfigPath).exists())) {
    return {
      configEnv: {},
      fullConfigPath,
      exists: false,
    };
  }

  return {
    configEnv: await parseConfigFile(fullConfigPath),
    fullConfigPath,
    exists: true,
  };
}
