import { beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { join } from "path";

// Builds and npm take longer than the default 5 s on a small server.
setDefaultTimeout(120_000);

const repoRoot = join(import.meta.dir, "..");

async function getPackFiles() {
  const proc = Bun.spawn(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: Bun.env,
  });

  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  if (exitCode !== 0) {
    throw new Error(`npm pack --dry-run failed: ${stderr || stdout}`);
  }

  const parsed = JSON.parse(stdout.slice(stdout.indexOf("[\n  {"))) as Array<{
    files: Array<{ path: string }>;
  }>;
  return parsed[0]?.files.map((file) => file.path).sort() ?? [];
}

describe("published package contents", () => {
  beforeAll(async () => {
    const b = Bun.spawn(["bun", "run", "build"], { cwd: repoRoot, stdout: "ignore", stderr: "ignore" });
    await b.exited;
  }, 120000);

  test("includes dashboard runtime bridge and built runtime artifacts", async () => {
    const files = await getPackFiles();
    expect(files).toContain("dashboard/lib/runtime.ts");
    expect(files).toContain("dist/api.js");
    expect(files).toContain("dist/server.js");
    expect(files).toContain("dist/deploy.js");
    expect(files).toContain("dist/deps.js");
    expect(files).toContain("dist/log-rotation.js");
  });

  test("ships the source the Arpeh board loads, without tests", async () => {
    const files = await getPackFiles();
    expect(files).toContain("src/sdk.ts");
    expect(files).toContain("src/control.ts");
    expect(files.filter((file) => file.includes(".test."))).toEqual([]);
  });
});
