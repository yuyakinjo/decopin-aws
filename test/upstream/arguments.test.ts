/** 対応した方式の全てのコマンドの引数の一覧が、本物の aws から取り出した台帳と一致する */
import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ArgumentTable } from '../../src/args.ts';
import { selectProtocol } from '../../src/client.ts';
import { dataName, loadService } from '../../src/data.ts';
import { hyphenate } from '../../src/model.ts';

const IMPLEMENTED = new Set(['json', 'rest-json']);
const LEDGER = resolve(import.meta.dir, '../../ledger');

interface Entry {
  id: string;
  kind: string;
  operation: string;
  protocol: string;
  paginated: boolean;
  arguments: {
    name: string;
    type: string;
    required: boolean;
    positional: boolean;
    nargs?: string;
    choices?: string[];
  }[];
}

/** 台帳の書き方にそろえる */
function describeTable(table: ArgumentTable): Entry['arguments'] {
  return [...table.arguments.values()].map((argument) => {
    const base = { name: argument.name, required: argument.required, positional: false };
    switch (argument.kind) {
      case 'member':
        return { ...base, type: argument.shape.type, ...(argument.shape.type === 'list' && { nargs: '*' }) };
      case 'negative':
        return { ...base, type: 'boolean' };
      case 'page':
        return { ...base, type: argument.type };
      case 'skeleton':
        return { ...base, type: 'string', nargs: '?', choices: ['input', 'output', 'yaml-input'] };
      default:
        return { ...base, type: 'string' };
    }
  });
}

const normalize = (list: Entry['arguments']) =>
  list.map(({ name, type, required, positional, nargs, choices }) => ({
    name,
    type,
    required,
    positional,
    nargs,
    choices,
  }));

test('全てのコマンドの名前と、対応した方式の全ての引数が、台帳と一致する', async () => {
  const failures: string[] = [];
  let checked = 0;
  for (const file of readdirSync(LEDGER)) {
    const { service: name, commands } = (await Bun.file(join(LEDGER, file)).json()) as {
      service: string;
      commands: Entry[];
    };
    for (const entry of commands) {
      if (entry.kind === 'model' && `${name}/${hyphenate(entry.operation, 'operation')}` !== entry.id)
        failures.push(`${entry.id}: 名前が違う`);
      if (entry.kind !== 'model' || !IMPLEMENTED.has(entry.protocol)) continue;
      checked++;
      const service = loadService(dataName(name));
      if (!service || !selectProtocol(service.model)) {
        failures.push(`${entry.id}: サービス定義が無い`);
        continue;
      }
      const operation = service.model.operation(entry.operation);
      const actual = describeTable(new ArgumentTable(operation, service.paginators[entry.operation] ?? null, {}));
      if (!Bun.deepEquals(normalize(actual), normalize(entry.arguments))) {
        const at = entry.arguments.findIndex(
          (wanted, i) => !Bun.deepEquals(normalize([wanted]), normalize(actual.slice(i, i + 1))),
        );
        failures.push(`${entry.id}: ${JSON.stringify(actual[at])} != ${JSON.stringify(entry.arguments[at])}`);
      }
    }
  }
  expect({ count: failures.length, first: failures.slice(0, 12) }).toEqual({ count: 0, first: [] });
  expect(checked).toBeGreaterThan(17_000);
});
