import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { join } from "path";

const bgrDir = mkdtempSync(join(process.env.BGRUN_HOME!, "migration-"));
const legacyDbPath = join(bgrDir, "bgr_v2.sqlite");

async function importFreshDbModule(options?: { silenceLogs?: boolean }) {
  const suffix = `${Date.now()}-${Math.random()}`;
  if (!options?.silenceLogs) {
    return await import(`../src/db.ts?case=${suffix}`);
  }

  const originalLog = console.log;
  console.log = () => {};
  try {
    return await import(`../src/db.ts?case=${suffix}`);
  } finally {
    console.log = originalLog;
  }
}

function freshTestDbPath() {
  const testDbName = `bgrun-migration-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`;
  return join(bgrDir, testDbName);
}

beforeEach(() => {
  rmSync(legacyDbPath, { force: true });
  const legacyDb = new Database(legacyDbPath);
  legacyDb.exec(
    `CREATE TABLE IF NOT EXISTS legacy_marker (value TEXT); INSERT INTO legacy_marker (value) VALUES ('legacy');`,
  );
  legacyDb.close();
});

afterAll(() => {
  delete process.env.BGRUN_DISABLE_LEGACY_MIGRATION;
});

describe("legacy DB migration guard", () => {
  test("skips legacy copy when BGRUN_DISABLE_LEGACY_MIGRATION=1", async () => {
    const testDbPath = freshTestDbPath();
    process.env.BGRUN_DISABLE_LEGACY_MIGRATION = "1";
    const rc = await import("../src/runtime-context");
    const rt = rc.resolveBgrunRuntime({ home: bgrDir, db: testDbPath });
    const mod = await importFreshDbModule();
    rc.withBgrunRuntime(rt, () => mod.getDb());
    expect(existsSync(rt.dbPath)).toBe(true);
    const db = new Database(rt.dbPath);
    const marker = db
      .query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'legacy_marker'`,
      )
      .get() as { name: string } | null;
    db.close();
    expect(marker).toBeNull();
  });

  test("still migrates legacy DB by default", async () => {
    const testDbPath = freshTestDbPath();
    delete process.env.BGRUN_DISABLE_LEGACY_MIGRATION;
    const rc = await import("../src/runtime-context");
    const rt = rc.resolveBgrunRuntime({ home: bgrDir, db: testDbPath });
    const mod = await importFreshDbModule({ silenceLogs: true });
    rc.withBgrunRuntime(rt, () => mod.getDb());
    expect(existsSync(rt.dbPath)).toBe(true);
    const db = new Database(testDbPath);
    const marker = db
      .query(`SELECT value FROM legacy_marker LIMIT 1`)
      .get() as { value: string } | null;
    db.close();
    expect(marker?.value).toBe("legacy");
  });
});
