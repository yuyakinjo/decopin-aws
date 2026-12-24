/**
 * 上流の Python を手元のスタブに対して動かし、`test/upstream/cli.recorded.json` に結果を記録する。
 *
 *   bun test/record/cli.ts <python3.14> <依存パッケージの site-packages>
 */
import { join } from 'node:path';
import { UPSTREAM_VERSION, upstreamDirectory } from '../../src/data.ts';
import { CASES } from '../cases.ts';
import { Stub, type Result } from '../stub.ts';

const [python, site] = process.argv.slice(2);
if (!python || !site) throw new Error('使い方: bun test/record/cli.ts <python3.14> <site-packages>');
const program = `import sys; sys.path[:0] = ${JSON.stringify([upstreamDirectory(), site])}; from awscli.clidriver import main; sys.exit(main())`;

const stub = new Stub();
const results: Result[] = [];
const queue = [...CASES.entries()];
await Promise.all(
  Array.from({ length: 8 }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const [at, item] = job;
      results[at] = await stub.run(item, async (args, env) => {
        const child = Bun.spawn([python, '-I', '-X', 'utf8', '-B', '-c', program, ...args], {
          env,
          cwd: stub.home,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [out, err, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { code, out, err };
      });
    }
  }),
);
stub.stop();
const lines = results.map((result, at) => JSON.stringify({ args: CASES[at]!.args, env: CASES[at]!.env, ...result }));
await Bun.write(
  join(import.meta.dir, '../upstream/cli.recorded.json'),
  `{"upstream":"${UPSTREAM_VERSION}","results":[\n${lines.join(',\n')}\n]}\n`,
);
