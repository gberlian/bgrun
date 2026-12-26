import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Even when run from a managed shell, never inherit a live home or database.
const home = mkdtempSync(join(tmpdir(), 'bgrun-tests-'));
process.env.BGRUN_HOME = home;
delete process.env.BGRUN_DB;
delete process.env.DB_NAME;
process.on('exit', () => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
