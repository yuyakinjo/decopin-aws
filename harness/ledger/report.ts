import { join } from 'node:path';
import { canonical } from '../hash.ts';
import { countChanges, type Change } from './diff.ts';
import type { Argument, Extracted, Ledger } from './types.ts';

const CAUSE_LABEL = { interface: '引数', model: 'API 定義', code: 'Python' };

export const summarize = (before: Ledger, after: Ledger, changes: Change[]): string => {
  const n = countChanges(changes);
  const same = after.commands.size - n.added - n.behaviour - n.docs;
  return [
    `${before.upstream.tag} → ${after.upstream.tag}`,
    `追加 ${n.added} / 廃止 ${n.removed} / 挙動の変更 ${n.behaviour} / 説明文だけ ${n.docs} / 変化なし ${same}`,
    `共通コード: ${before.shared === after.shared ? '変化なし' : '変更あり'}`,
  ].join('\n');
};

const describe = (a: Argument): string =>
  [a.type, a.required && '必須', a.positional && '位置引数', a.nargs !== undefined && `nargs=${a.nargs}`,
    a.choices && `選択肢=${JSON.stringify(a.choices)}`, a.default !== undefined && `既定値=${JSON.stringify(a.default)}`]
    .filter(Boolean).join(', ');

export function argumentChanges(before: Argument[], after: Argument[]): string[] {
  const a = new Map(before.map((x) => [x.name, x]));
  const b = new Map(after.map((x) => [x.name, x]));
  const out: string[] = [];
  for (const [name, x] of b) {
    const old = a.get(name);
    if (!old) out.push(`追加 \`${name}\` (${describe(x)})`);
    else if (canonical(old) !== canonical(x)) out.push(`変更 \`${name}\` (${describe(old)}) → (${describe(x)})`);
  }
  for (const [name, x] of a) if (!b.has(name)) out.push(`廃止 \`${name}\` (${describe(x)})`);
  if (!out.length && before.map((x) => x.name).join() !== after.map((x) => x.name).join()) out.push('引数の順序');
  return out;
}

type Shapes = Record<string, Record<string, any>>;

async function readShapes(source: string): Promise<Map<string, Shapes>> {
  const base = join(source, 'awscli/botocore/data');
  // 同じサービスに複数の版があれば、botocore と同じく最も新しい日付を使う
  const latest = new Map<string, string>();
  for (const f of [...new Bun.Glob('*/*/service-2.json').scanSync(base)].sort()) latest.set(f.split('/')[0]!, f);
  return new Map(await Promise.all([...latest].map(async ([service, f]) =>
    [service, (await Bun.file(join(base, f)).json()).shapes as Shapes] as const)));
}

const stripDocs = (x: unknown): unknown =>
  Array.isArray(x) ? x.map(stripDocs)
    : x && typeof x === 'object'
      ? Object.fromEntries(Object.entries(x).filter(([k, v]) => !(k === 'documentation' && typeof v === 'string'))
          .map(([k, v]) => [k, stripDocs(v)]))
      : x;

export function shapeChanges(before: Shapes, after: Shapes): string[] {
  const out: string[] = [];
  for (const name of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const a = stripDocs(before[name]) as Shapes[string] | undefined;
    const b = stripDocs(after[name]) as Shapes[string] | undefined;
    if (!a || !b) {
      out.push(`型の${a ? '廃止' : '追加'} \`${name}\` (${(a ?? b)!.type})`);
      continue;
    }
    const { members: am = {}, ...ar } = a;
    const { members: bm = {}, ...br } = b;
    for (const m of new Set([...Object.keys(am), ...Object.keys(bm)])) {
      if (!am[m]) out.push(`追加 \`${name}.${m}\` (${bm[m].shape})`);
      else if (!bm[m]) out.push(`廃止 \`${name}.${m}\` (${am[m].shape})`);
      else if (canonical(am[m]) !== canonical(bm[m]))
        out.push(`変更 \`${name}.${m}\` ${JSON.stringify(am[m])} → ${JSON.stringify(bm[m])}`);
    }
    for (const k of new Set([...Object.keys(ar), ...Object.keys(br)])) {
      if (canonical(ar[k] ?? null) === canonical(br[k] ?? null)) continue;
      if (k === 'enum') {
        const add = (br.enum ?? []).filter((v: string) => !(ar.enum ?? []).includes(v));
        const del = (ar.enum ?? []).filter((v: string) => !(br.enum ?? []).includes(v));
        out.push(`変更 \`${name}\` の値: ${[add.length && `追加 ${add.join(', ')}`, del.length && `廃止 ${del.join(', ')}`].filter(Boolean).join(' / ') || '順序'}`);
      } else out.push(`変更 \`${name}\` の ${k}: ${JSON.stringify(ar[k])} → ${JSON.stringify(br[k])}`);
    }
  }
  return out;
}

async function pythonDiff(before: string, after: string, file: string): Promise<string> {
  const path = async (dir: string) => ((await Bun.file(join(dir, file)).exists()) ? join(dir, file) : '/dev/null');
  // 差分があるとき diff は 1 を返す。2 以上だけが失敗
  const p = Bun.spawn(['diff', '-u', await path(before), await path(after)], { stdout: 'pipe' });
  const text = await p.stdout.text();
  if ((await p.exited) > 1) throw new Error(`差分を作れません: ${file}`);
  return text.split('\n').slice(2).join('\n').trimEnd();
}

export interface ReportInput {
  before: Ledger;
  after: Ledger;
  changes: Change[];
  beforeRaw: Extracted;
  afterRaw: Extracted;
  beforeSource: string;
  afterSource: string;
}

/** PR に載せる差分の報告書を Markdown で作る。 */
export async function renderReport(r: ReportInput): Promise<string> {
  const { before, after, changes } = r;
  const range = `${before.upstream.tag}...${after.upstream.tag}`;
  const out = [`# aws-cli ${before.upstream.tag} → ${after.upstream.tag}`, '',
    ...summarize(before, after, changes).split('\n').slice(1).map((l) => `- ${l}`),
    `- 上流の差分: https://github.com/aws/aws-cli/compare/${range}`, ''];
  const pick = (t: Change['type']) => changes.filter((c) => c.type === t);

  for (const [type, title] of [['added', '追加'], ['removed', '廃止']] as const) {
    const list = pick(type);
    if (list.length) out.push(`## ${title} (${list.length})`, '', ...list.map((c) => `- \`${c.id}\` (${(c.after ?? c.before)!.kind})`), '');
  }
  const behaviour = pick('behaviour');
  if (behaviour.length) {
    out.push(`## 挙動の変更 (${behaviour.length})`, '');
    for (const c of behaviour) {
      out.push(`- \`${c.id}\`: ${c.causes.map((k) => CAUSE_LABEL[k]).join('、')}`);
      if (c.causes.includes('interface'))
        out.push(...argumentChanges(c.before!.arguments, c.after!.arguments).map((l) => `  - ${l}`));
    }
    out.push('');
  }
  const [oldShapes, newShapes] = await Promise.all([readShapes(r.beforeSource), readShapes(r.afterSource)]);
  const shapes = [...newShapes].filter(([s]) => oldShapes.has(s))
    .map(([s, v]) => [s, shapeChanges(oldShapes.get(s)!, v)] as const).filter(([, l]) => l.length);
  if (shapes.length) {
    out.push('## API 定義の型の変更', '');
    for (const [s, lines] of shapes) out.push(`### ${s}`, '', ...lines.map((l) => `- ${l}`), '');
  }
  const files = [...new Set([...Object.keys(r.beforeRaw.files), ...Object.keys(r.afterRaw.files)])]
    .filter((f) => r.beforeRaw.files[f] !== r.afterRaw.files[f]).sort();
  const shared = new Set([...r.beforeRaw.sharedFiles, ...r.afterRaw.sharedFiles]);
  for (const [title, list] of [
    ['共通コードの差分', files.filter((f) => shared.has(f))],
    ['個別コマンドのコードの差分', files.filter((f) => !shared.has(f))],
  ] as const) {
    if (!list.length) continue;
    out.push(`## ${title} (${list.length})`, '');
    const diffs = await Promise.all(list.map((f) => pythonDiff(r.beforeSource, r.afterSource, f)));
    list.forEach((f, i) => out.push(`<details><summary>${f}</summary>`, '', '````diff', diffs[i]!, '````', '', '</details>', ''));
  }
  const docs = pick('docs');
  if (docs.length) out.push(`## 説明文だけの変更 (${docs.length})`, '', docs.map((c) => `\`${c.id}\``).join(', '), '');
  return `${out.join('\n').trimEnd()}\n`;
}
