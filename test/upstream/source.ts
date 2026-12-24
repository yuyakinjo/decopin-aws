/** 上流のテストデータの置き場所 */
import { join } from 'node:path';
import { upstreamDirectory } from '../../src/data.ts';

export const UPSTREAM_TESTS = join(upstreamDirectory(), 'tests');

export const readText = (path: string): Promise<string> => Bun.file(join(UPSTREAM_TESTS, path)).text();
