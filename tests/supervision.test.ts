import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createBgrun } from "../src/api";
import { isBootInstalled, writeBootScript } from "../src/boot";
import { getGuardStatus, stopGuard } from "../src/guard-service";
import { updateProcessOwnership } from "../src/db";
import { rotateLogFile } from "../src/log-rotation";
import { findManagedProcessPid } from "../src/platform";
import { resolveBgrunRuntime, withBgrunRuntime } from "../src/runtime-context";

// Real processes in a separate bgrun home. The operating system's own boot entries are not touched:
// the tests run the script that the boot entry runs.
setDefaultTimeout(60_000);
const unix = test.skipIf(process.platform === "win32");
const root = realpathSync(mkdtempSync(join(tmpdir(), "bgrun-supervision-")));
const home = join(root, "home");
const db = join(home, "bgrun.sqlite");
const b = createBgrun({ home, db });
const inHome = <T>(operation: () => T) => withBgrunRuntime(resolveBgrunRuntime({ home, db }), operation);
const saved = { ...process.env };
const IDLE = "setInterval(()=>{},1000);";

function script(name: string, code: string): string {
  const path = join(root, `${name}.js`);
  writeFileSync(path, code);
  return `bun ${path}`;
}

async function until<T>(label: string, read: () => Promise<T> | T, timeoutMs = 25_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await Bun.sleep(100);
  }
  const readTail = (file: string) => (existsSync(join(home, file)) ? readFileSync(join(home, file), "utf8").slice(-1500) : "");
  const services = await Promise.all((await b.list()).map(async (p) => ({ ...p, history: (await b.history(p.name)).slice(0, 4) })));
  throw new Error(
    `Timed out waiting for: ${label}\nguard ${JSON.stringify(await b.guardStatus())}\n${readTail("guard-out.txt")}\n${readTail("guard-err.txt")}\n${readTail("boot.log")}\n${JSON.stringify(services, null, 1)}`,
  );
}

const runningWithNewPid = (name: string, oldPid: number) =>
  until(`${name} back with a new PID`, async () => {
    const p = await b.get(name);
    return p?.status === "running" && p.pid !== oldPid ? p : null;
  });
const matching = (text: string) =>
  Bun.spawnSync(["pgrep", "-f", text]).stdout.toString().trim().split("\n").filter(Boolean);

beforeAll(() => {
  process.env.BGR_STARTUP_HEALTH_GRACE_MS = "200";
  process.env.BGR_GUARD_INTERVAL_MS = "250";
});

afterAll(async () => {
  await inHome(() => stopGuard()).catch(() => {});
  for (const { name } of await b.list()) await b.remove(name).catch(() => {});
  for (const key of ["BGR_STARTUP_HEALTH_GRACE_MS", "BGR_GUARD_INTERVAL_MS", "BGRUN_DB"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

unix("a crashing service restarts with growing delays, and a stop is respected", async () => {
  await b.start({ name: "crash", command: script("crash", "setTimeout(()=>process.exit(1),600)"), cwd: root, guard: true });
  const restarts = await until("three restarts", async () => {
    const rows = (await b.history("crash")).filter((row) => row.event === "guard_restart").reverse();
    return rows.length >= 3 ? rows : null;
  });
  expect(restarts.slice(0, 3).map((row) => row.details.backoffMs)).toEqual([1_000, 2_000, 4_000]);
  expect(restarts[0]!.details.reason).toBe("crash");
  const at = restarts.map((row) => Date.parse(row.at));
  expect(at[1]! - at[0]!).toBeGreaterThan(800);
  expect(at[2]! - at[1]!).toBeGreaterThan(1_800);
  // A new service with the same name does not inherit the delay.
  await b.remove("crash");
  const since = new Date().toISOString();
  await b.start({ name: "crash", command: script("crash", "setTimeout(()=>process.exit(1),600)"), cwd: root, guard: true });
  const fresh = await until("a restart of the new service", async () =>
    (await b.history("crash")).reverse().find((row) => row.event === "guard_restart" && row.at > since));
  expect(fresh.details.backoffMs).toBe(1_000);
  await b.stop("crash");
  await Bun.sleep(5_000);
  expect((await b.get("crash"))!.status).toBe("stopped");
});

unix("the boot script brings back the guard and guarded services, and leaves stopped ones alone", async () => {
  const web = await b.start({ name: "web", command: script("web", IDLE), cwd: root, guard: true });
  const plain = await b.start({ name: "plain", command: script("plain", IDLE), cwd: root });
  await b.start({ name: "off", command: script("off", IDLE), cwd: root, guard: true });
  await b.stop("off");
  const boot = inHome(() => writeBootScript());
  expect(inHome(() => isBootInstalled())).toBe(true);
  const guard = (await b.guardStatus()).pid!;
  // What a reboot leaves behind: files, but no process.
  for (const pid of [guard, web.pid!, plain.pid!]) process.kill(pid, "SIGKILL");
  await until("guard gone", async () => !(await b.guardStatus()).running);

  // Looking at a dead service must not turn it into one that was stopped on purpose.
  expect((await b.list()).find((p) => p.name === "web")!.status).toBe("stopped");
  expect((await b.get("web"))!.status).toBe("stopped");

  const cronLike = { env: { PATH: "/usr/bin:/bin" }, cwd: "/" };
  const first = Bun.spawnSync(["/bin/sh", boot], cronLike);
  expect(first.exitCode).toBe(0);
  await runningWithNewPid("web", web.pid!);
  const restarted = (await b.guardStatus()).pid!;
  expect(restarted).not.toBe(guard);
  expect((await b.get("off"))!.status).toBe("stopped");
  expect((await b.get("plain"))!.status).toBe("stopped");

  // The next minute: the guard runs, so nothing happens.
  expect(Bun.spawnSync(["/bin/sh", boot], cronLike).exitCode).toBe(0);
  expect((await b.guardStatus()).pid).toBe(restarted);
  await b.stop("web");
  rmSync(boot);
});

unix("a killed guard leaves services running", async () => {
  const p = await b.start({ name: "steady", command: script("steady", IDLE), cwd: root, guard: true });
  process.kill((await b.guardStatus()).pid!, "SIGKILL");
  await until("guard gone", async () => !(await b.guardStatus()).running);
  expect((await b.get("steady"))!.pid).toBe(p.pid);
  await b.ensure({ name: "steady", command: p.command, cwd: root, guard: true });
  expect(inHome(getGuardStatus).running).toBe(true);
  expect((await b.get("steady"))!.pid).toBe(p.pid);
  await b.stop("steady");
});

unix("the guard restarts a service above BGR_MEMORY_LIMIT, with a history entry", async () => {
  const p = await b.start({
    name: "hungry",
    command: script("hungry", "const keep=require('crypto').randomBytes(250*1024*1024);setInterval(()=>{for(let i=0;i<keep.length;i+=4096)keep[i]++},100)"),
    cwd: root,
    env: { BGR_MEMORY_LIMIT: "150m" },
    guard: true,
  });
  expect(p.guarded).toBe(true);
  expect(p.memoryLimitMb).toBe(150);
  const row = await until("memory restart", async () => (await b.history("hungry")).find((r) => r.event === "guard_restart"));
  expect(row.details.reason).toBe("memory");
  expect(row.details.memoryLimitMb).toBe(150);
  expect(Number(row.details.memoryBytes)).toBeGreaterThan(150 * 1024 * 1024);
  await b.stop("hungry");
});

unix("the guard's restart size comes from .config.toml, not from the shell or an env file", async () => {
  const start = (name: string, files: Record<string, string>, args: string[], env: Record<string, string> = {}) => {
    const cwd = mkdtempSync(join(root, `${name}-`));
    writeFileSync(join(cwd, "app.js"), IDLE);
    for (const [file, text] of Object.entries(files)) writeFileSync(join(cwd, file), text, { mode: 0o600 });
    return Bun.spawnSync(
      ["bun", join(import.meta.dir, "../src/index.ts"), "--name", name, "--directory", cwd, "--command", "bun app.js", ...args.map((a) => a.replace("CWD", cwd))],
      { cwd, env: { ...process.env, BGRUN_HOME: home, BGRUN_DB: db, ...env } },
    );
  };
  expect(start("size-toml", { ".config.toml": '[bgr]\nmemory_limit = "500m"\n' }, []).exitCode).toBe(0);
  expect(start("size-shell", {}, [], { BGR_MEMORY_LIMIT: "500m" }).exitCode).toBe(0);
  expect(start("size-file", { "app.env": "BGR_MEMORY_LIMIT=500m\n" }, ["--env-file", "CWD/app.env"]).exitCode).toBe(0);
  expect((await b.get("size-toml"))!.memoryLimitMb).toBe(500);
  expect((await b.get("size-shell"))!.memoryLimitMb).toBeNull();
  expect((await b.get("size-file"))!.memoryLimitMb).toBeNull();
  for (const name of ["size-toml", "size-shell", "size-file"]) await b.stop(name);
});

unix("a private env file reaches the service at every start and is shown nowhere", async () => {
  const secret = "s3cret-value-4711";
  const envFile = join(root, "app.env");
  const seen = join(root, "seen.txt");
  writeFileSync(envFile, `# comment\nAPP_SECRET="${secret}"\n`, { mode: 0o600 });
  const command = script("envy", `require('fs').appendFileSync(${JSON.stringify(seen)},process.env.APP_SECRET+'\\n');${IDLE}`);
  const p = await b.start({ name: "envy", command, cwd: root, envFile, guard: true });
  process.kill(p.pid!, "SIGKILL");
  const again = await runningWithNewPid("envy", p.pid!);
  await until("second start", () => readFileSync(seen, "utf8") === `${secret}\n${secret}\n`);

  const cli = (...args: string[]) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "../src/index.ts"), ...args], {
      cwd: root,
      env: { ...process.env, BGRUN_HOME: home, BGRUN_DB: db },
    }).stdout.toString();
  const details = cli("envy");
  expect(details).toContain(envFile);
  const shown = [details, cli("--json-full"), cli("envy", "--logs"), cli("envy", "--history"), JSON.stringify(await b.list())].join("\n");
  expect(shown).toContain("envy");
  expect(shown).not.toContain(secret);
  for (const file of readdirSync(home).filter((name) => name.startsWith("bgrun.sqlite")))
    expect(readFileSync(join(home, file)).includes(secret)).toBe(false);
  expect(statSync(home).mode & 0o077).toBe(0);
  expect(statSync(db).mode & 0o077).toBe(0);

  chmodSync(envFile, 0o644);
  await expect(b.restart("envy")).rejects.toThrow("readable by every user");
  expect((await b.get("envy"))!.pid).toBe(again.pid);
  await b.stop("envy");
});

unix("stop waits for a clean exit and kills only after the timeout", async () => {
  const flag = join(root, "clean.txt");
  await b.start({
    name: "polite",
    command: script("polite", `process.on('SIGTERM',()=>setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(flag)},'x');process.exit(0)},900));${IDLE}`),
    cwd: root,
  });
  await b.stop("polite");
  expect(existsSync(flag)).toBe(true);

  await b.start({ name: "stubborn", command: script("stubborn", `process.on('SIGTERM',()=>{});${IDLE}`), cwd: root, stopTimeoutMs: 1_000 });
  const started = Date.now();
  await b.stop("stubborn");
  expect(Date.now() - started).toBeGreaterThan(900);
  expect(Date.now() - started).toBeLessThan(6_000);
  expect(matching(join(root, "stubborn.js"))).toEqual([]);
});

unix("restarting a service leaves another service it started running", async () => {
  const inner = script("inner", IDLE);
  await b.start({
    name: "opener",
    command: script(
      "opener",
      `import { createBgrun } from ${JSON.stringify(join(import.meta.dir, "../src/api.ts"))};\ncreateBgrun(${JSON.stringify({ home, db })}).start({name:'inner',command:${JSON.stringify(inner)},cwd:${JSON.stringify(root)},detached:true}).catch(()=>{});${IDLE}`,
    ),
    cwd: root,
  });
  const first = await until("inner service", () => b.get("inner"));
  await b.restart("opener");
  const after = (await b.get("inner"))!;
  expect(after.status).toBe("running");
  expect(after.pid).toBe(first.pid);
  await b.stop("opener");
  await b.stop("inner");
});

unix("children left by a crashed service end before it starts again", async () => {
  script("orphan", IDLE);
  const orphan = join(root, "orphan.js");
  const p = await b.start({
    name: "holder",
    command: script("holder", `Bun.spawn([process.execPath,${JSON.stringify(orphan)}]);${IDLE}`),
    cwd: root,
    guard: true,
  });
  const [before] = await until("child", () => (matching(orphan).length === 1 ? matching(orphan) : null));
  process.kill(p.pid!, "SIGKILL");
  await runningWithNewPid("holder", p.pid!);
  await until("one new child", () => matching(orphan).length === 1 && matching(orphan)[0] !== before);
  await b.stop("holder");
  expect(matching(orphan)).toEqual([]);
});

unix("a service whose start was never recorded is found again instead of running twice", async () => {
  const current = join(root, "current");
  symlinkSync(root, current);
  const p = await b.start({ name: "single", command: script("single", IDLE), cwd: current, guard: true });
  // What a guard killed right after starting the service leaves behind: the old, dead PID.
  inHome(() => updateProcessOwnership("single", 999_999, "gone"));
  await runningWithNewPid("single", p.pid!);
  const after = (await b.get("single"))!;
  expect(matching(join(root, "single.js"))).toEqual([String(after.pid)]);
  await b.stop("single");
});

unix("a child left by a crashed service is not taken for the service", async () => {
  // The forked shell has the command line, folder and markers of the service itself.
  writeFileSync(join(root, "fork.sh"), "(while :; do sleep 0.2; done) &\nwhile :; do sleep 0.2; done\n");
  const first = await b.start({ name: "fork", argv: ["/bin/sh", join(root, "fork.sh")], cwd: root, stopTimeoutMs: 1_000 });
  process.kill(first.pid!, "SIGKILL");
  for (const wait of [100, 200]) {
    await Bun.sleep(wait);
    expect(await inHome(() => findManagedProcessPid("fork", first.command, root))).toBeNull();
  }
  const second = await b.start({ name: "fork" });
  expect(second.status).toBe("running");
  expect(second.pid).not.toBe(first.pid);
  await until("only the two shells of the new start", () => matching(join(root, "fork.sh")).length === 2, 5_000);
  await b.stop("fork");
});

unix("a start script that ends with exec stays under control", async () => {
  const wrapper = join(root, "wrapper.sh");
  writeFileSync(wrapper, "exec sleep 4103\n");
  const p = await b.start({ name: "wrapped", command: `sh ${wrapper}`, cwd: root });
  await until("exec", () => matching("sleep 4103").length === 1);
  expect((await b.get("wrapped"))!.pid).toBe(p.pid);
  await b.stop("wrapped");
  expect(matching("sleep 4103")).toEqual([]);
});

unix("ports and memory include the processes a service starts", async () => {
  const portFile = join(root, "port.txt");
  script("listener", `const s=Bun.serve({port:0,hostname:'127.0.0.1',fetch:()=>new Response('x')});require('fs').writeFileSync(${JSON.stringify(portFile)},String(s.port));`);
  const p = await b.start({
    name: "parent",
    command: script("parent", `Bun.spawn([process.execPath,${JSON.stringify(join(root, "listener.js"))}]);${IDLE}`),
    cwd: root,
  });
  const port = Number(await until("port", () => existsSync(portFile) && readFileSync(portFile, "utf8")));
  const seen = (await b.get("parent"))!;
  expect(seen.pid).toBe(p.pid);
  expect(seen.ports).toEqual([port]);
  const row = (await b.resources()).find((item) => item.name === "parent")!;
  expect(row.ports).toEqual([port]);
  const own = Number(Bun.spawnSync(["ps", "-o", "rss=", "-p", String(p.pid)]).stdout.toString()) * 1024;
  expect(row.memory).toBeGreaterThan(own * 1.2);
  // Processes that end while the ports are read must not hide the ports of other services.
  await b.start({ name: "restless", argv: ["/bin/sh", "-c", "while :; do sleep 0.02; done"], cwd: root });
  try {
    for (let i = 0; i < 15; i++)
      expect((await b.resources()).find((item) => item.name === "parent")!.ports).toEqual([port]);
  } finally {
    await b.stop("restless");
  }
  await b.stop("parent");
});

unix("the same SDK works through a separate bgrun process", async () => {
  process.env.BGRUN_DB = db;
  const remote = createBgrun({ user: userInfo().username, home });
  await remote.start({ name: "far", command: script("far", `console.log('hello from far');${IDLE}`), cwd: root, group: "g" });
  expect((await remote.list({ group: "g" })).map((p) => p.name)).toEqual(["far"]);
  await until("log line", async () => (await remote.logs("far", { lines: 5 })).stdout.includes("hello from far"));
  const pid = (await remote.get("far"))!.pid;
  expect((await remote.restart("far")).pid).not.toBe(pid);
  expect((await remote.stop("far")).status).toBe("stopped");
  expect(await remote.get("missing")).toBeNull();
  await expect(remote.stop("missing")).rejects.toThrow("No process found");
});

test("log rotation keeps the newest lines while the service keeps writing", () => {
  const path = join(root, "big.log");
  writeFileSync(path, Array.from({ length: 60_000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") + "\n");
  expect(rotateLogFile(path, 1_000_000)).toBe(true);
  appendFileSync(path, "after\n");
  const text = readFileSync(path, "utf8");
  expect(text.length).toBeLessThan(501_000);
  expect(text).toContain("line 59999 ");
  expect(text.endsWith("x\nafter\n")).toBe(true);
  expect(rotateLogFile(path, 1_000_000)).toBe(false);
});
