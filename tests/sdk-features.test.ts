import { expect, test, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBgrun } from "../src/api";

// Builds and npm take longer than the default 5 s on a small server.
setDefaultTimeout(120_000);

const home = mkdtempSync(join(tmpdir(), "bgrun-sdk-features-"));
const b = createBgrun({ home });
const alive = (pat: string) => Bun.spawnSync(["pgrep", "-f", pat]).exitCode === 0;

test("failed start reports exit code and error lines", async () => {
  const err = await b.start({ name: "f1", command: "bun", argv: ["bun", "-e", "console.error('boom');process.exit(3)"] }).catch((e) => String(e));
  expect(err).toContain("exit code 3");
  expect(err).toContain("boom");
});

test("group survives restart and filters list; port is reported; logs append", async () => {
  const out = join(home, "g-out.log");
  const argv = ["bun", "-e", "console.log('hello');Bun.serve({port:Number(process.env.PORT),fetch:()=>new Response('x')});setInterval(()=>{},1000)"];
  const p = await b.start({ name: "g1", command: "bun", argv, group: "grp", stdout: out, env: { PORT: "47981" } });
  expect(p.status).toBe("running");
  await Bun.sleep(500);
  expect((await b.get("g1"))!.ports).toEqual([47981]);
  await b.restart("g1");
  expect((await b.list({ group: "grp" })).map((x) => x.name)).toEqual(["g1"]);
  expect((await b.list({ group: "other" })).length).toBe(0);
  expect(readFileSync(out, "utf8").match(/hello/g)!.length).toBeGreaterThanOrEqual(2);
  await b.stop("g1");
});

test("stop ends the whole process tree", async () => {
  await b.start({ name: "t1", command: "bun", argv: ["bun", "-e", "Bun.spawn(['sleep','4101']);setInterval(()=>{},1000)"] });
  await Bun.sleep(800);
  expect(alive("sleep 4101")).toBe(true);
  await b.stop("t1");
  await Bun.sleep(800);
  expect(alive("sleep 4101")).toBe(false);
});

test("adopt registers a running process after checking it", async () => {
  const s = Bun.spawn(["sleep", "4102"]);
  await expect(b.adopt({ name: "a2", pid: s.pid, command: "nginx" })).rejects.toThrow("not the expected process");
  await expect(b.adopt({ name: "a3", pid: 999999 })).rejects.toThrow("not running");
  const a = await b.adopt({ name: "a1", pid: s.pid, command: "sleep 4102" });
  expect(a.status).toBe("running");
  expect(a.pid).toBe(s.pid);
  await b.stop("a1");
  await Bun.sleep(700);
  expect(alive("sleep 4102")).toBe(false);
});
