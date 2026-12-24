/** 上流の Python を動かして記録した結果と、`main` を同じ引数で動かした結果を比べる */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../../src/cli.ts';
import { UPSTREAM_VERSION } from '../../src/data.ts';
import { CASES, knownDifference, type Case } from '../cases.ts';
import { Stub, TIME_ZONE, type Result } from '../stub.ts';
import recorded from './cli.recorded.json';

const stub = new Stub();
const directory = process.cwd();
const zone = process.env.TZ;
beforeAll(() => {
  process.chdir(stub.home); // `file://v.json` のような相対パスのため
  process.env.TZ = TIME_ZONE;
});
afterAll(() => {
  process.chdir(directory);
  process.env.TZ = zone ?? 'Etc/UTC';
  stub.stop();
});

function capture() {
  let text = '';
  return { sink: { write: (part: string) => void (text += part), flush: async () => {} }, text: () => text };
}

function run(item: Case, extra: Record<string, string> = { DECOPIN_AWS_UNSAFE: '1' }): Promise<Result> {
  return stub.run(item, async (args, env) => {
    const [stdout, stderr] = [capture(), capture()];
    const code = await main(args, {
      env: { ...env, ...extra },
      stdout: stdout.sink,
      stderr: stderr.sink,
      tty: false,
      columns: 80,
    });
    return { code, out: stdout.text(), err: stderr.text() };
  });
}

describe('記録した上流の結果と同じ', () => {
  test('記録が、いまの一覧と版のもの', () => {
    expect(recorded.upstream).toBe(UPSTREAM_VERSION);
    expect(recorded.results.map(({ args }) => args)).toEqual(CASES.map(({ args }) => args));
  });

  for (const [at, item] of CASES.entries()) {
    const known = knownDifference(item);
    test(`${at}: aws ${item.args.join(' ').slice(0, 120)}${known ? ` (違いが残る: ${known})` : ''}`, async () => {
      const { args: _, env: __, ...wanted } = recorded.results[at]!;
      const got = await run(item);
      if (known) expect(got).not.toEqual(wanted as unknown as Result);
      else expect(got).toEqual(wanted as unknown as Result);
    });
  }
});

describe('unsafe の関門', () => {
  const item: Case = { args: ['dynamodb', 'list-tables'], replies: [{ body: { TableNames: ['a'] } }] };

  for (const value of [undefined, '', '0', 'true']) {
    test(`DECOPIN_AWS_UNSAFE=${value} では通信せずに止まる`, async () => {
      const { code, out, err, requests } = await run(item, value === undefined ? {} : { DECOPIN_AWS_UNSAFE: value });
      expect({ code, out, requests }).toEqual({ code: 255, out: '', requests: [] });
      expect(err).toContain('DECOPIN_AWS_UNSAFE=1');
      expect(err).toContain('確かめていません');
    });
  }

  test('未対応のコマンドは、変数があっても通信せずに止まる', async () => {
    const { code, err, requests } = await run({ args: ['s3api', 'list-buckets'] });
    expect({ code, requests }).toEqual({ code: 255, requests: [] });
    expect(err).toContain('対応していません');
  });

  test('利用者の別名と同じ名前のコマンドは動かさない', async () => {
    const path = join(stub.home, '.aws/cli');
    mkdirSync(path);
    writeFileSync(join(path, 'alias'), '[toplevel]\ndynamodb = sts\n');
    try {
      const { code, requests } = await run(item);
      expect({ code, requests }).toEqual({ code: 255, requests: [] });
    } finally {
      rmSync(path, { recursive: true });
    }
  });
});
