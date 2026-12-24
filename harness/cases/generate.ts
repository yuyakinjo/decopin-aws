import type { Command } from '../ledger/types.ts';
import type { Acceptor, Operation, Pagination, Ref, Resolved, ServiceModel } from './model.ts';
import { BLOB_CRC64NVME, Builder, TIME_ISO, Unions, isScalar, scalar, type Tree, type Value } from './values.ts';
import { failure, success, type Response } from './wire.ts';

/** 引数の書き方と値の型 (extract.py の bindings)。 */
export interface Binding {
  name: string;
  flag: boolean;
  positional: boolean;
  many: boolean;
  /** API の入力メンバー。無ければカスタマイズが足した引数 */
  member?: string;
  shape?: Ref;
}
export interface Form {
  service: string;
  waiter: string | null;
  bindings: Binding[];
}

export interface Case {
  schemaVersion: 1;
  id: string;
  command: string;
  description: string;
  level: 'offline';
  argv: string[];
  files?: Record<string, string>;
  responses: Response[];
}

/** 機械的には作れない網羅。`cases/manual/` に同じ ID のケースを置いて補う */
export interface Gap {
  id: string;
  reason: string;
}

export interface Generated {
  cases: Case[];
  gaps: Gap[];
  /** 応答に入れた値。生成器の試験だけに使い、期待値としては保存しない */
  intended: Map<string, unknown>;
}

const INPUT_JSON = 'cli-input-json';
const INPUT_YAML = 'cli-input-yaml';
const SKELETON = 'generate-cli-skeleton';
const PAGE_SIZE = 'page-size';
const MAX_ITEMS = 'max-items';
const STARTING_TOKEN = 'starting-token';
const FILE = 'input.bin';
const asList = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

/** aws の入出力で使う JSON の形にする。 */
export function toCli(model: ServiceModel, ref: Ref, value: Value): unknown {
  const s = model.resolve(ref);
  if (s.document || s.jsonvalue || value === null) return value;
  switch (s.type) {
    case 'structure': return Object.fromEntries(Object.entries(value as Tree)
      .map(([k, v]) => [k, toCli(model, s.members![k]!, v)]));
    case 'map': return Object.fromEntries(Object.entries(value as Tree).map(([k, v]) => [k, toCli(model, s.value!, v)]));
    case 'list': return (value as Value[]).map((v) => toCli(model, s.member!, v));
    case 'timestamp': return TIME_ISO;
    default: return value;
  }
}

class Generator {
  private readonly cases: Case[] = [];
  private readonly gaps: Gap[] = [];
  private readonly intended = new Map<string, unknown>();
  private readonly op: Operation;
  private readonly protocol: string;
  private readonly input: Resolved | undefined;
  private readonly bindings: Map<string, Binding>;
  private readonly page: Pagination | undefined;
  private readonly discovery: Response[];
  private readonly required: Tree;
  /** 指定すると aws が自動のページングを止める、API 自身の引数 */
  private readonly manual: Binding[];
  private readonly inputUnions = new Unions();
  private readonly outputUnions = new Unions();

  constructor(private readonly command: Command, private readonly form: Form, private readonly model: ServiceModel) {
    this.op = model.operations[command.operation!]!;
    this.protocol = command.protocol!;
    this.input = this.op.input && model.resolve(this.op.input);
    this.bindings = new Map(form.bindings.map((b) => [b.name, b]));
    this.page = command.kind === 'waiter' ? undefined : model.pagination[command.operation!];
    this.discovery = this.op.endpointdiscovery?.required ? [this.discover()] : [];
    this.required = this.tree(this.op.input, new Unions(), true);
    const members = this.page ? [...asList(this.page.input_token), this.page.limit_key] : [];
    this.manual = form.bindings.filter((b) => b.member && members.includes(b.member));
  }

  run(): Generated {
    if (this.form.waiter) this.waiter(this.model.waiters[this.form.waiter]!.acceptors);
    else this.operation();
    this.error();
    this.invalid();
    if (this.bindings.has(SKELETON))
      this.add('skeleton', '入力のひな型を出す', [...this.positionals(), `--${SKELETON}`, 'input'], []);
    this.uncovered();
    return { cases: this.cases, gaps: this.gaps, intended: this.intended };
  }

  /** どのケースにも現れない引数が無いことを確かめる。 */
  private uncovered(): void {
    const words = new Set(this.cases.filter((c) => c.id !== 'type').flatMap((c) => c.argv));
    const left = this.form.bindings.filter((b) => !b.positional && !words.has(`--${b.name}`)).map((b) => `--${b.name}`);
    if (left.length) this.gaps.push({ id: 'arguments', reason: `どのケースにも現れない引数: ${left.join(' ')}` });
  }

  // ---- 通常の操作 ----

  private operation(): void {
    this.add('required', '必須引数だけ。空の応答', this.args(this.required, true), [this.respond({})]);
    const first = this.output();
    this.full(first);
    if (this.page) this.paging(this.page);
    if (this.bindings.has(INPUT_JSON)) {
      const value = this.outputUnions.remaining ? this.output() : first;
      this.add('input-json', '--cli-input-json と、否定形のフラグ', this.jsonArgs(), [this.respond(value)], value);
    }
    else {
      const flags = this.form.bindings.filter((b) => this.negative(b)).map((b) => `--${b.name}`);
      if (flags.length) this.add('no-flags', '否定形のフラグ', [...this.args(this.required, true), ...flags], [this.respond(first)], first);
    }
    // 共用体の選択肢が残っていれば、使い切るまで応答を足す
    const once = this.page ? ['--no-paginate'] : [];
    for (let i = 2; this.outputUnions.remaining; i++) {
      const value = this.output();
      this.add(`output-${i}`, '応答の共用体の別の選択肢', [...this.args(this.required, true), ...once], [this.respond(value)], value);
    }
  }

  private full(value: Tree): void {
    // API 自身に --page-size があると、続きの位置を指定する引数とは一緒に使えない
    const clash = this.page && !this.page.limit_key && this.bindings.get(PAGE_SIZE)?.member;
    const apart = clash ? this.manual : [];
    const args = this.args(this.fullInput(), false, ...apart.map((b) => b.name));
    // 自動のページングが効くと、応答にある続きを取りに行く
    const once = this.page && this.manual.length === apart.length;
    this.add('full', '全ての引数。全フィールドが埋まった応答', once && !clash ? [...args, '--no-paginate'] : args,
      [this.respond(clash ? this.lastPage(value) : value)], clash ? undefined : value);
    if (apart.length) this.add('manual-page', '続きの位置を自分で指定する',
      [...this.args(this.required, true), ...apart.flatMap((b) => [`--${b.name}`, ...this.words(b, undefined)])], [this.respond(value)], value);
  }

  /** 続きが無いことを示す応答にする。 */
  private lastPage(value: Tree): Tree {
    const last = structuredClone(value);
    for (const t of asList(this.page!.output_token)) if (!t.includes('[')) unset(last, parsePath(t));
    if (this.page!.more_results) this.set(last, this.page!.more_results, false);
    return last;
  }

  private paging(page: Pagination): void {
    const tokens = asList(page.output_token);
    const first = this.output();
    const inputs = asList(page.input_token).map((k) => this.model.resolve(this.input!.members![k]!));
    // 受け取った値は次の要求にそのまま使われるので、入力側の長さの条件に合わせる
    tokens.forEach((t, i) => this.set(first, t, `token-${i + 1}`.padEnd(inputs[i]?.min ?? 0, 'x')));
    if (page.more_results) this.set(first, page.more_results, true);
    const last = this.lastPage(first);
    // 1 ページの件数などが必須の API では、自動のページングが常に止まる
    const stopped = this.manual.some((b) => b.member! in this.required);

    if (stopped) this.add('pages', '続きがあっても次のページへ進まない', this.args(this.required, true), [this.respond(first)], first);
    else this.add('pages', '2 ページの応答', this.args(this.required, true), [this.respond(first), this.respond(last)]);
    this.add('no-paginate', '続きがあっても 1 ページで止める',
      [...this.args(this.required, true), '--no-paginate'], [this.respond(first)], first);
    const options: string[] = [];
    const size = this.bindings.get(PAGE_SIZE);
    // API 自身の引数も PageSize だと、--page-size は手動のページングとみなされ、他の指定と一緒に使えない
    if (size && this.pageInput(size) && page.limit_key) {
      const limit = this.model.resolve(this.input!.members![page.limit_key]!);
      const words = [`--${PAGE_SIZE}`, String(scalar(limit, page.limit_key))];
      if (/^page_?size$/i.test(page.limit_key))
        this.add('page-size', '1 ページの件数', [...this.args(this.required, true), ...words], [this.respond(first)], first);
      else options.push(...words);
    }
    if (this.bindings.has(MAX_ITEMS)) options.push(`--${MAX_ITEMS}`, '1');
    if (this.bindings.has(STARTING_TOKEN)) {
      const start = Object.fromEntries(asList(page.input_token).map((k) => {
        const ref = this.input!.members![k]!;
        return [k, toCli(this.model, ref, new Builder(this.model, new Unions()).build(ref, k)!)];
      }));
      const words = [`--${STARTING_TOKEN}`, Buffer.from(JSON.stringify(start)).toString('base64')];
      if (asList(page.input_token).some((k) => /^starting_?token$/i.test(k)))
        this.add('starting-token', '続きの位置を指定する', [...this.args(this.required, true), ...words], [this.respond(first)], first);
      else options.push(...words);
    }
    // 件数を数えるのはリストと、先頭の項目にある文字列だけ。map などの API では、1 件に絞っても次のページへ進む
    const results = asList(page.result_key).map((k) => parsePath(k).reduce<Value | undefined>(
      (v, step) => (v as Tree | undefined)?.[step], first));
    const lists = results.some((v) => Array.isArray(v)) || typeof results[0] === 'string';
    if (options.length && stopped)
      this.add('page-options', '自動のページングが止まるため、一緒に使えない', [...this.args(this.required, true), ...options], []);
    else if (options.length)
      this.add('page-options', '続きから 1 件だけ取る', [...this.args(this.required, true), ...options],
        lists ? [this.respond(first)] : [this.respond(first), this.respond(last)]);
  }

  // ---- waiter ----

  private waiter(acceptors: Acceptor[]): void {
    const outcome = (state: 'success' | 'failure'): Response | undefined => {
      for (const a of acceptors) {
        if (a.state !== state) continue;
        if (a.matcher === 'error') {
          if (typeof a.expected === 'string') return this.fail(a.expected);
          if (a.expected === false) return this.respond({});
          continue;
        }
        if (a.matcher === 'status') {
          const status = Number(a.expected);
          return status < 300 ? { ...this.respond({}), status } : { ...this.fail(String(status)), status };
        }
        const value = this.satisfy(a);
        if (value) return this.respond(value);
      }
      return undefined;
    };
    const done = outcome('success');
    if (done) {
      this.add('required', '必須引数だけ。すぐに条件を満たす応答', this.args(this.required, true), [done]);
      this.add('full', '全ての引数', this.args(this.fullInput(), false), [done]);
      if (this.bindings.has(INPUT_JSON)) this.add('input-json', '--cli-input-json と、否定形のフラグ', this.jsonArgs(), [done]);
    } else this.gaps.push({ id: 'full', reason: '成功の条件を満たす応答を機械的に作れない' });
    if (acceptors.some((a) => a.state === 'failure')) {
      const failed = outcome('failure');
      if (failed) this.add('failure', '失敗の条件を満たす応答', this.args(this.required, true), [failed]);
      else this.gaps.push({ id: 'failure', reason: '失敗の条件を満たす応答を機械的に作れない' });
    }
    // 元の操作がページングに対応していると、waiter にもその引数が付く。ただし aws は送信前に失敗する
    const page = this.form.bindings.filter(this.pageInput).flatMap((b) => [`--${b.name}`, b.name === STARTING_TOKEN ? 'token' : '1']);
    if (page.length) this.add('page-options', 'ページングの引数', [...this.args(this.required, true), ...page], []);
    // 待ち時間を挟む再試行は、本物の aws では実時間がかかるため、機械的には作らない
  }

  /** 条件を満たす最小の応答を作る。読めない式なら undefined。 */
  private satisfy(a: Acceptor): Tree | undefined {
    const text = a.argument!;
    const PATH = '[\\w.\\[\\]*-]+';
    let path = text;
    let value = a.expected as Value;
    let match: RegExpMatchArray | null;
    if (a.expected === true && (match = text.match(new RegExp(`^length\\((${PATH})(\\[\\?.*\\])?\\) == \`0\`$`)))) {
      const out: Tree = {};
      return this.put(out, this.op.output!, parsePath(match[1]!), []) ? out : undefined;
    }
    if (a.expected === true && (match = text.match(new RegExp(`^length\\((${PATH})\\) > \`0\`$`)))) {
      const out: Tree = {};
      return this.put(out, this.op.output!, parsePath(match[1]!), undefined) ? out : undefined;
    }
    if (a.expected === true && (match = text.match(new RegExp(`^(${PATH}) != '[^']*'( && \\1 != '[^']*')*$`)))) {
      path = match[1]!;
      value = 'OTHER';
    } else if (!new RegExp(`^${PATH}$`).test(text)) return undefined;
    const out: Tree = {};
    return this.op.output && this.put(out, this.op.output, parsePath(path), value) ? out : undefined;
  }

  // ---- 失敗 ----

  private error(): void {
    const errors = (this.op.errors ?? []).map((ref) => ({ ref, s: this.model.resolve(ref) }));
    // 再試行される種類のエラーは、共通機能として別に検証する
    // waiter が「まだ」とみなすエラーを返すと、待ち続けてしまう
    const waiting = (this.form.waiter ? this.model.waiters[this.form.waiter]!.acceptors : [])
      .filter((a) => a.state === 'retry').map((a) => String(a.expected));
    const pick = errors.find(({ s }) => !waiting.includes(s.error?.code ?? s.name!) && !waiting.includes(String(s.error?.httpStatusCode ?? 400))
      && (s.error?.httpStatusCode ?? 400) < 500 && s.error?.httpStatusCode !== 429
      && !/throttl|toomany|limitexceeded|slowdown|timeout|expired/i.test(s.error?.code ?? s.name!));
    const response = pick ? this.fail(pick.s.error?.code ?? pick.s.name!, pick.ref) : this.fail('AccessDeniedException');
    if (!this.bindings.has(INPUT_YAML)) {
      this.add('error', 'API エラーの応答', this.args(this.required, true), [response]);
      return;
    }
    // 1 行に 1 つのメンバーを書く。値は JSON の書き方で、YAML としても正しい
    const yaml = Object.entries(this.cliInput(this.required)).map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`).join('') || '{}';
    this.add('error', 'API エラーの応答。入力は --cli-input-yaml',
      [...this.unbound(true), `--${INPUT_YAML}`, yaml], [response]);
  }

  private invalid(): void {
    // 冪等性トークンは必須でも、省けば aws が埋める
    if (this.command.arguments.some((a) => a.required)) this.add('missing', '必須引数の欠落', [], []);
    const target = this.form.bindings.map((b) => ({ b, s: this.shapeOf(b) }))
      .filter(({ b, s }) => s && !b.flag && b.member && !this.pageInput(b))
      .map(({ b, s }) => {
        const bad = s!.type === 'structure' || s!.type === 'map' || (s!.type === 'list' && !isScalar(this.model.resolve(s!.member!))) ? '{'
          : /^(integer|long|float|double)$/.test(s!.type) ? 'abc'
          : s!.type === 'timestamp' ? 'not-a-time'
          : undefined;
        return { b, bad };
      }).find(({ bad }) => bad);
    if (target) {
      const rest = this.args(this.required, true, target.b.name);
      this.add('type', `型の誤り (--${target.b.name})`, [...rest, `--${target.b.name}`, target.bad!], []);
    }
  }

  // ---- 引数 ----

  private pageInput = (b: Binding): boolean => !b.member && [PAGE_SIZE, MAX_ITEMS, STARTING_TOKEN].includes(b.name);
  private special = (b: Binding): boolean => this.pageInput(b) || [INPUT_JSON, INPUT_YAML, SKELETON].includes(b.name);
  private negative = (b: Binding): boolean => b.flag && b.name.startsWith('no-') && this.bindings.has(b.name.slice(3));

  private shapeOf(b: Binding): Resolved | undefined {
    const ref = b.member ? this.input!.members![b.member]! : b.shape;
    return ref && this.model.resolve(ref);
  }

  private tree(ref: Ref | undefined, unions: Unions, requiredOnly = false, skip?: (m: Resolved) => boolean): Tree {
    if (!ref) return {};
    return (new Builder(this.model, unions, { requiredOnly, skip }).build(ref) ?? {}) as Tree;
  }

  private fullInput(): Tree {
    const out = this.tree(this.op.input, this.inputUnions);
    for (const b of this.form.bindings) {
      if (!b.member || b.member in out) continue;
      const ref = this.input!.members![b.member]!;
      const v = new Builder(this.model, new Unions()).build(ref, b.member);
      if (v !== undefined) out[b.member] = v;
    }
    return out;
  }

  private args(input: Tree, requiredOnly: boolean, ...except: string[]): string[] {
    const head: string[] = [];
    const out: string[] = [];
    for (const b of this.form.bindings) {
      if (this.special(b) || this.negative(b) || except.includes(b.name)) continue;
      const argument = this.command.arguments.find((a) => a.name === b.name)!;
      if (requiredOnly && !argument.required && !b.positional && !(b.member && b.member in input)) continue;
      const words = this.words(b, b.member ? input[b.member] : undefined);
      if (b.positional) head.push(...words);
      else out.push(`--${b.name}`, ...words);
    }
    return [...head, ...out];
  }

  /** API の入力に対応しない引数だけ。JSON や YAML で渡せない分を補う。 */
  private unbound(requiredOnly: boolean): string[] {
    const names = new Set(this.form.bindings.filter((b) => b.member).map((b) => b.name));
    const out: string[] = [...this.positionals()];
    for (const b of this.form.bindings) {
      if (names.has(b.name) || b.positional || this.special(b) || this.negative(b)) continue;
      const argument = this.command.arguments.find((a) => a.name === b.name)!;
      if (argument.required || !requiredOnly) out.push(`--${b.name}`, ...this.words(b, undefined));
    }
    return out;
  }

  private positionals(): string[] {
    return this.form.bindings.filter((b) => b.positional).flatMap((b) => this.words(b, undefined));
  }

  private jsonArgs(): string[] {
    const input = this.cliInput(this.fullInput());
    const flags = this.form.bindings.filter((b) => this.negative(b));
    for (const b of flags) if (b.member) delete input[b.member];
    return [...this.unbound(true), `--${INPUT_JSON}`, JSON.stringify(input), ...flags.map((b) => `--${b.name}`)];
  }

  private cliInput(value: Tree): Record<string, unknown> {
    return this.op.input ? (toCli(this.model, this.op.input, value) as Record<string, unknown>) : {};
  }

  private words(b: Binding, value: Value | undefined): string[] {
    if (b.flag) return [];
    const ref = b.member ? this.input!.members![b.member]! : b.shape;
    const choice = b.member ? undefined : this.command.arguments.find((a) => a.name === b.name)?.choices?.[0];
    if (!ref || choice !== undefined) return [String(choice ?? b.name)];
    const s = this.model.resolve(ref);
    const v = value ?? new Builder(this.model, new Unions()).build(ref, b.member ?? b.name) ?? b.name;
    if (s.type === 'blob' && s.streaming) return [FILE];
    if (b.many && Array.isArray(v) && isScalar(this.model.resolve(s.member!)))
      return (toCli(this.model, ref, v) as Value[]).map(String);
    const cli = toCli(this.model, ref, v);
    return [typeof cli === 'object' ? JSON.stringify(cli) : String(cli)];
  }

  // ---- 応答 ----

  private output(): Tree {
    const out = this.tree(this.op.output, this.outputUnions);
    const members = this.op.output ? this.model.resolve(this.op.output).members ?? {} : {};
    // 状態コードを写すメンバーは、値を選べない
    for (const [k, m] of Object.entries(members)) if (m.location === 'statusCode') out[k] = this.op.http?.responseCode ?? 200;
    // 本文の検査値が違うと aws は失敗する。1 つだけ正しい値にし、残りは検査されない分割アップロードの形にする
    for (const algorithm of this.op.httpChecksum?.responseAlgorithms ?? []) {
      const k = `Checksum${algorithm}`;
      if (k in out) out[k] = algorithm === 'CRC64NVME' ? BLOB_CRC64NVME : `${out[k]}-1`;
    }
    return out;
  }

  private respond(value: Tree): Response {
    return success(this.model, this.protocol, this.op, value);
  }

  private fail(code: string, ref?: Ref): Response {
    return failure(this.model, this.protocol, ref, code, this.tree(ref, new Unions()));
  }

  private discover(): Response {
    const op = Object.values(this.model.operations).find((o) => o.endpointoperation)!;
    return success(this.model, this.protocol, op, { Endpoints: [{ Address: 'discovered.example.com', CachePeriodInMinutes: 60 }] });
  }

  private add(id: string, description: string, args: string[], responses: Response[], intended?: Tree): void {
    const argv = [...this.command.id.split('/'), ...args];
    this.cases.push({
      schemaVersion: 1, id, command: this.command.id, description, level: 'offline', argv,
      ...(argv.includes(FILE) && { files: { [FILE]: 'decopin' } }),
      responses: responses.length ? [...this.discovery, ...responses] : [],
    });
    if (!intended || !this.op.output) return;
    const s = this.model.resolve(this.op.output);
    const visible = Object.fromEntries(Object.entries(intended).filter(([k]) => {
      const m = this.model.resolve(s.members![k]!);
      return !m.eventstream && !(m.type === 'blob' && k === s.payload);
    }));
    this.intended.set(id, toCli(this.model, this.op.output, visible));
  }

  private set(tree: Tree, path: string, value: Value): void {
    if (!this.put(tree, this.op.output!, parsePath(path), value))
      throw new Error(`${this.command.id}: 応答に ${path} を設定できません`);
  }

  /** パスの先に値を置く。途中の構造は型に合わせて作る。value が undefined なら、型から作った値を置く。 */
  private put(tree: Tree, ref: Ref, path: string[], value: Value | undefined): boolean {
    const place = (at: Ref, rest: string[], before: Value | undefined, name: string): Value | undefined => {
      const s = this.model.resolve(at);
      const [step, ...next] = rest;
      if (step === undefined) {
        // DynamoDB のように、続きを表す値が文字列でなくキーの組になっている API がある
        if (value === undefined || (typeof value === 'string' && !isScalar(s)))
          return this.tree({ type: 'structure', members: { [name]: at } }, new Unions())[name] ?? {};
        if (typeof value === 'string' && /^(integer|long)$/.test(s.type)) return Number(value.replace(/\D/g, '')) || 1;
        return value;
      }
      if (s.type === 'list') {
        const items = Array.isArray(before) && before.length ? before : [undefined];
        const after = place(s.member!, step === '[]' ? next : rest, items.at(-1) as Value | undefined, name);
        return after === undefined ? undefined : [...items.slice(0, -1) as Value[], after];
      }
      if (s.type === 'map') {
        const key = step === '*' ? 'key' : step;
        const after = place(s.value!, next, (before as Tree | undefined)?.[key], key);
        return after === undefined ? undefined : { ...(before as Tree | undefined), [key]: after };
      }
      const member = s.members?.[step];
      if (!member) return undefined;
      const after = place(member, next, (before as Tree | undefined)?.[step], step);
      return after === undefined ? undefined : { ...(before as Tree | undefined), [step]: after };
    };
    const after = place(ref, path, tree, 'output');
    if (after === undefined) return false;
    Object.assign(tree, after);
    return true;
  }
}

/** `A.B[].C`、`A[-1].B`、`A || B` (先頭だけ) を段に分ける。 */
export function parsePath(text: string): string[] {
  return text.split(' || ')[0]!.replace(/\[(-1)?\]/g, '.[]').split('.').filter(Boolean);
}

function unset(tree: Tree, path: string[]): void {
  let at: Tree | undefined = tree;
  for (const step of path.slice(0, -1)) at = at?.[step] as Tree | undefined;
  if (at) delete at[path.at(-1)!];
}

export function generate(command: Command, form: Form, model: ServiceModel): Generated {
  return new Generator(command, form, model).run();
}
