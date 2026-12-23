import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// A stand-in for ssh runs the remote command line in a local shell, as sshd does.
setDefaultTimeout(60_000);
const root = realpathSync(mkdtempSync(join(tmpdir(), "bgrun-remote-")));
const home = join(root, "remote home");
const bin = join(root, "bin");
const sshLog = join(root, "ssh.log");
const source = join(import.meta.dir, "../src");
const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, BGR_STARTUP_HEALTH_GRACE_MS: "200" };

function run(argv: string[]) {
  const result = Bun.spawnSync([process.execPath, ...argv], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}
const cli = (...args: string[]) => run([join(source, "index.ts"), "--host", "box", "--home", home, ...args]);

beforeAll(() => {
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sshLog}'\nwhile [ $# -gt 1 ]; do shift; done\nexec sh -c "$1"\n`);
  writeFileSync(join(bin, "bgrun"), `#!/bin/sh\nunset BGRUN_HOME BGRUN_DB\necho 'login banner'\nexec '${process.execPath}' '${join(source, "index.ts")}' "$@"\n`);
  for (const name of ["ssh", "bgrun"]) chmodSync(join(bin, name), 0o755);
  writeFileSync(join(root, "web.js"), "console.log('hello',process.argv[2]);setInterval(()=>{},1000)");
});
afterAll(() => {
  cli("--delete", "web");
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")("list, logs, start, stop and restart over SSH, from the command line and the SDK", () => {
  const command = `bun ${join(root, "web.js")} "it's here"`;
  const started = cli("--name", "web", "--command", command, "--directory", root);
  expect(started.err).toBe("");
  expect(started.code).toBe(0);
  expect(cli().out).toMatch(/web +● running/);
  expect(cli("web", "--logs").out).toContain("hello it's here");
  expect(cli("--restart", "web").code).toBe(0);
  expect(cli("--stop", "web").code).toBe(0);
  expect(cli().out).toMatch(/web +○ stopped/);
  expect(cli("--stop", "missing").code).not.toBe(0);
  expect(cli("--restart", "web", "--umask", "0077", "--after-start", "echo after >> after.txt").code).toBe(0);
  expect(readFileSync(join(root, "after.txt"), "utf8")).toBe("after\n");
  expect(cli("--stop", "web").code).toBe(0);
  const job = cli("job", "--directory", root, "--", "/bin/sh", "-c", "echo once; exit 5");
  expect([job.code, job.out]).toEqual([5, "login banner\nonce\n"]);

  writeFileSync(
    join(root, "probe.ts"),
    `import { createBgrun } from ${JSON.stringify(join(source, "api.ts"))};
const b = createBgrun({ host: "box", home: ${JSON.stringify(home)} });
const started = await b.start({ name: "web", command: ${JSON.stringify(command)}, cwd: ${JSON.stringify(root)} });
const listed = await b.list();
const job = await b.job({ argv: ["/bin/sh", "-c", "exit 3"], cwd: ${JSON.stringify(root)} });
const restarted = await b.restart("web");
const logs = await b.logs("web", { lines: 1 });
const stopped = await b.stop("web");
const error = await b.stop("missing").catch((e) => e.message);
console.log(JSON.stringify({ job: job.exitCode, saved: listed.map((p) => [p.umask, p.afterStart]), listed: listed.map((p) => p.status), changed: started.pid !== restarted.pid, log: logs.stdout.trim(), stopped: stopped.status, error }));`,
  );
  const probe = run([join(root, "probe.ts")]);
  expect(probe.err).toBe("");
  expect(JSON.parse(probe.out)).toEqual({
    job: 3,
    saved: [["0077", "echo after >> after.txt"]],
    listed: ["running"],
    changed: true,
    log: "hello it's here",
    stopped: "stopped",
    error: "No process found named 'missing'",
  });
  for (const line of readFileSync(sshLog, "utf8").trim().split("\n")) expect(line).toContain("BatchMode=yes");
});
