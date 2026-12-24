import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dir, '..');
export const CACHE = join(ROOT, '.cache');
export const LEDGER_DIR = join(ROOT, 'ledger');
export const CASES_DIR = join(ROOT, 'cases/generated');
export const LOCK_FILE = join(ROOT, 'upstream.lock.json');
export const SCHEMA_DIR = join(ROOT, 'schemas');
