import { Database } from 'bun:sqlite';
import type { Extracted } from './types.ts';

/**
 * 公式の索引のほうが誤っていると、本物の `aws` を実行して確かめたもの (2.44.7)。
 * 食い違いが消えたら照合を失敗させるので、不要になった例外は残らない。
 */
export interface KnownErrors {
  /** 索引に無いが、実際には使えるコマンド。 */
  commands: string[];
  /** 索引に無いが、実際には使える引数。 */
  arguments: Record<string, string[]>;
}

export const KNOWN_INDEX_ERRORS: KnownErrors = {
  // 上流は取り除くつもりだが、遅延読み込みの登録表 (handlers_registry.py) に行が無く、
  // 単独で実行すると残る。索引は全サービスを 1 プロセスで処理するため、取り除かれている。
  commands: ['sagemakertrainingsessionruntime/sample-training-session-with-response-stream'],
  // 索引は、同期方式が登録される前に引数を読んでいる。
  arguments: { 's3/sync': ['size-only', 'exact-timestamps', 'delete'] },
};

/** 公式配布物の `ac.index` と、コマンドの集合と引数を照合する。食い違いを文章で返す。 */
export function compareWithIndex(
  raw: Pick<Extracted, 'nodes'>,
  indexPath: string,
  knownErrors: KnownErrors = KNOWN_INDEX_ERRORS,
): string[] {
  const db = new Database(indexPath, { readonly: true });
  try {
    const id = (parent: string, command: string) => `${parent}.${command}`.split('.').slice(1).join('/');
    const expected = new Map<string, string[]>();
    const nodes = db.query("select parent, command from command_table where parent != ''").all() as
      { parent: string; command: string }[];
    for (const n of nodes) expected.set(id(n.parent, n.command), []);
    const params = db
      .query("select * from param_table where parent != '' order by param_id")
      .all() as Record<'parent' | 'command' | 'argname' | 'type_name' | 'nargs' | 'positional_arg' | 'required', any>[];
    const show = (name: string, type: string, nargs: unknown, positional: boolean, required: boolean) =>
      `${name}:${type}:${nargs ?? '-'}:${positional ? 'positional' : 'option'}:${required ? 'required' : 'optional'}`;
    for (const p of params) {
      const positional = p.positional_arg === true || ['1', 'True'].includes(String(p.positional_arg));
      expected.get(id(p.parent, p.command))
        ?.push(show(p.argname, p.type_name, p.nargs, positional, Boolean(p.required)));
    }

    const problems: string[] = [];
    const actual = new Set(raw.nodes.map(([path]) => path));
    for (const path of expected.keys()) if (!actual.has(path)) problems.push(`索引にだけある: ${path}`);
    for (const [path, args] of raw.nodes) {
      const want = expected.get(path);
      if (!want) {
        if (!knownErrors.commands.includes(path)) problems.push(`台帳にだけある: ${path}`);
        continue;
      }
      const known = knownErrors.arguments[path] ?? [];
      const got = args.filter((a) => !known.includes(a.name))
        .map((a) => show(a.name, a.type, a.nargs, a.positional, a.required));
      const odd = [...got.filter((x) => !want.includes(x)), ...want.filter((x) => !got.includes(x))];
      if (odd.length) problems.push(`引数が違う: ${path} (${odd.slice(0, 5).join(', ')})`);
      else if (got.join() !== want.join()) problems.push(`引数の順序が違う: ${path}`);
    }
    for (const path of knownErrors.commands)
      if (!actual.has(path) || expected.has(path)) problems.push(`索引の既知の誤りが解消しています: ${path}`);
    for (const [path, names] of Object.entries(knownErrors.arguments)) {
      const args = raw.nodes.find(([p]) => p === path)?.[1].map((a) => a.name) ?? [];
      const indexed = (expected.get(path) ?? []).map((x) => x.split(':')[0]!);
      const stale = names.filter((n) => !args.includes(n) || indexed.includes(n));
      if (stale.length) problems.push(`索引の既知の誤りが解消しています: ${path} (${stale.join(', ')})`);
    }
    return problems;
  } finally {
    db.close();
  }
}
