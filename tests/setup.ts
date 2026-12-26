import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Tests never use the bgrun home of whoever runs them.
process.env.BGRUN_HOME ??= mkdtempSync(join(tmpdir(), 'bgrun-tests-'));
