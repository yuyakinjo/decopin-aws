import { parseArgs } from 'node:util';
import { checkLedger } from './ledger/check.ts';
import { sync } from './ledger/sync.ts';
import { LEDGER_DIR, LOCK_FILE, SCHEMA_DIR } from './paths.ts';

const USAGE = `使い方:
  bun flow sync [tag] [--report <file>]  上流を取り込み、台帳を作り直す (既定は最新のタグ)
  bun flow check                         台帳の形式と、手での編集が無いことを調べる

next, verify, status, report は M2 以降で作る (docs/spec.md の 12 章)`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { report: { type: 'string' }, help: { type: 'boolean' } },
  });
  const [command, ...rest] = positionals;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (command === 'sync' && rest.length <= 1) {
    console.log(await sync({ tag: rest[0], report: values.report }));
    return 0;
  }
  if (command === 'check' && !rest.length) {
    const problems = await checkLedger({ ledger: LEDGER_DIR, lock: LOCK_FILE, schemas: SCHEMA_DIR });
    if (problems.length) {
      console.error(problems.slice(0, 50).join('\n'));
      console.error(`違反 ${problems.length} 件`);
      return 1;
    }
    console.log('違反はありません');
    return 0;
  }
  console.error(USAGE);
  return 1;
}

process.exitCode = await main(process.argv.slice(2)).catch((e: Error) => {
  console.error(e.message);
  return 1;
});
