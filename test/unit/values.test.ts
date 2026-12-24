/** 短縮記法、`--query`、出力形式を、上流の部品から記録した結果と比べる。上流のソースは要らない */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { compile } from '../../src/jmespath.ts';
import { format } from '../../src/output/format.ts';
import { dumps, loads, type Dict, type Value } from '../../src/python.ts';
import { ShorthandParser } from '../../src/shorthand.ts';

/** `test/record/values.py` の DOCUMENT と同じ */
const DOCUMENT = loads(`{
  "foo": {"bar": [1, 2.5, 3], "baz": "str", "a": null},
  "items": [{"a": 1, "b": "x"}, {"a": 3, "b": "y"}, {"a": 2}],
  "bar": ["b", "a", "c"], "baz": [[1, 2], [3], 4], "a": 1, "b": -2.5, "q k": true, "e": [], "m": {}
}`);

async function render(name: string, given: Dict): Promise<string> {
  let out = '';
  const options = {
    query: null,
    table: { color: false, terminalWidth: Number(given.get('width')) },
    resetAfterWrite: false,
  };
  await format(name, 'Title', given.get('response') as Dict, options, {
    write: (text) => void (out += text),
    flush: async () => {},
  });
  return out;
}

function evaluate(kind: string, given: Value): Value | Promise<Value> {
  if (kind === 'shorthand') return new ShorthandParser({}).parse(given as string);
  if (kind === 'query') return compile(given as string).search(DOCUMENT);
  return render(kind, given as Dict);
}

const groups = new Map<string, [given: Value, wanted: Value][]>();
for (const line of (await Bun.file(join(import.meta.dir, 'values.recorded.jsonl')).text()).trimEnd().split('\n')) {
  const [kind, given, wanted] = loads(line) as [string, Value, Value];
  const rows: [string, Value][] = kind === 'format' ? [...(wanted as Dict)] : [[kind, wanted]];
  for (const [name, result] of rows) groups.set(name, [...(groups.get(name) ?? []), [given, result]]);
}

test('全ての種類の記録がある', () => {
  expect([...groups.keys()].sort()).toEqual(['json', 'query', 'shorthand', 'table', 'text', 'yaml', 'yaml-stream']);
});

for (const [kind, rows] of groups) {
  test(`${kind}: ${rows.length} 件`, async () => {
    for (const [given, wanted] of rows) {
      let got: [string, Value];
      try {
        got = ['value', await evaluate(kind, given)];
      } catch (error) {
        got = ['error', (error as Error).message];
      }
      // 表にできない値の誤りは Python の内部の文面なので、失敗することだけを合わせる
      if (kind === 'table' && (wanted as Dict).has('error') && got[0] === 'error') continue;
      // dumps は 1 と 1.0、キーの順も区別する
      expect(`${dumps(given)}\n${dumps(new Map([got]))}`).toBe(`${dumps(given)}\n${dumps(wanted)}`);
    }
  });
}
