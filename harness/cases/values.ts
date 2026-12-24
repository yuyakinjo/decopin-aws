import type { Ref, Resolved, ServiceModel } from './model.ts';

/**
 * 型から値を機械的に作る。値はメンバー名をキーにした木で、時刻は epoch 秒、blob は base64 で持つ。
 * 同じ定義からは必ず同じ値ができる。乱数や現在時刻は使わない。
 */
export type Value = string | number | boolean | null | Value[] | { [key: string]: Value };
export type Tree = { [key: string]: Value };

export const TIME = 1767323045; // 2026-01-02T03:04:05Z
export const TIME_ISO = '2026-01-02T03:04:05Z';
export const BLOB = 'ZGVjb3Bpbg=='; // "decopin"
export const BLOB_CRC64NVME = '0RhQ33mn/Vw='; // BLOB の CRC-64/NVME
const SCALARS = new Set(['string', 'integer', 'long', 'float', 'double', 'boolean', 'timestamp', 'blob', 'character']);
export const isScalar = (s: Resolved): boolean => SCALARS.has(s.type) && !s.jsonvalue;

/** エンドポイントの規則が中身を読む ARN。形が違うと、aws は送信前に失敗する。 */
function endpointArn(service: string, name: string): string {
  const resource: Record<string, [service: string, resource: string]> = {
    'kinesis': ['kinesis', /consumer/i.test(name) ? 'stream/example/consumer/example:1'
      : `${name.match(/queue|channel/i)?.[0].toLowerCase() ?? 'stream'}/example`],
    'dynamodb': ['dynamodb', 'table/example'],
    'dynamodbstreams': ['dynamodb', 'table/example/stream/2026-01-02T03:04:05.000'],
    'cloudfront-keyvaluestore': ['cloudfront', 'key-value-store/example'],
    's3control': ['s3', 'accesspoint/example'],
  };
  const [namespace, id] = resource[service] ?? [service, 'resource/example'];
  const region = namespace === 'cloudfront' ? '' : 'us-east-1';
  return `arn:aws:${namespace}:${region}:123456789012:${id}`;
}

export function scalar(s: Resolved, name: string, service = ''): Value {
  if (s.jsonvalue) return { [name]: 'value' };
  const min = s.min ?? 0;
  switch (s.type) {
    case 'integer':
    case 'long': return Math.max(min, Math.min(s.max ?? 7, 7));
    case 'float':
    case 'double': return Math.max(min, Math.min(s.max ?? 1.5, 1.5));
    case 'boolean': return true;
    case 'timestamp': return TIME;
    case 'blob': return min > 7 ? Buffer.alloc(min, 'decopin').toString('base64') : BLOB;
  }
  if (s.enum?.length) return s.enum[0]!;
  // エンドポイントの規則に渡る値だけは、規則が受け付ける形にする
  if (s.contextParam?.name === 'Bucket') return 'example-bucket';
  if (s.contextParam?.name === 'AccountId') return '123456789012';
  if (/ARN$/i.test(s.contextParam?.name ?? '') && /ARN$/i.test(name)) return endpointArn(service, name);
  const text = name.padEnd(min, 'x');
  return s.max && text.length > s.max ? text.slice(0, Math.max(s.max, 1)) : text;
}

/** 共用体は 1 つしか設定できない。どの選択肢まで使ったかを、作った値をまたいで覚える。 */
export class Unions {
  private readonly used = new Map<string, number>();
  private readonly size = new Map<string, number>();

  take(id: string, names: string[]): string {
    const n = this.used.get(id) ?? 0;
    this.used.set(id, n + 1);
    this.size.set(id, names.length);
    return names[n % names.length]!;
  }
  /** まだ使っていない選択肢の数。 */
  left(id: string, total: number): number {
    return Math.max(0, total - (this.used.get(id) ?? 0));
  }
  get remaining(): number {
    let sum = 0;
    for (const [id, n] of this.size) sum += this.left(id, n);
    return sum;
  }
}

export interface Options {
  /** 必須のメンバーだけを埋める */
  requiredOnly?: boolean;
  /** 構造体のメンバーを除く条件 */
  skip?: (member: Resolved) => boolean;
}

/**
 * 値を組み立てる。同じ型を全て展開すると、入れ子の深い API では値が際限なく大きくなる。
 * 型ごとに 1 回だけ全メンバーを埋め、2 回目以降は値型と必須のメンバーだけを埋める。
 */
export class Builder {
  private readonly seen = new Set<string>();

  constructor(
    private readonly model: ServiceModel,
    private readonly unions: Unions,
    private readonly options: Options = {},
  ) {}

  build(ref: Ref, name = 'value', stack: string[] = []): Value | undefined {
    const s = this.model.resolve(ref);
    if (s.document) return { document: name };
    switch (s.type) {
      case 'structure': return this.structure(s, stack);
      case 'list': return this.list(s, name, stack);
      case 'map': {
        const key = String(scalar(this.model.resolve(s.key!), 'key'));
        const value = this.build(s.value!, 'value', stack);
        if (value === undefined) return {};
        const out: Tree = { [key]: value };
        const keys = this.model.resolve(s.key!).enum ?? [];
        for (let i = 1; i < (s.min ?? 0); i++) out[keys[i] ?? `key${i + 1}`] = value;
        return out;
      }
      default: return scalar(s, name, this.model.name);
    }
  }

  private list(s: Resolved, name: string, stack: string[]): Value | undefined {
    const item = this.model.resolve(s.member!);
    const least = Math.max(1, s.min ?? 0);
    if (isScalar(item)) {
      const n = Math.max(1, Math.min(Math.max(least, 2), s.max || Infinity));
      const first = scalar(item, name);
      return Array.from({ length: n }, (_, i) => {
        if (item.enum) return item.enum[i % item.enum.length]!;
        if (typeof first !== 'string' || i === 0 || item.type !== 'string' || item.max) return first;
        return `${first}${i + 1}`;
      });
    }
    const alternatives = item.union && item.name ? Object.keys(item.members ?? {}).length : 0;
    const out: Value[] = [];
    const count = this.options.requiredOnly ? least : Math.max(least, this.unions.left(item.name ?? '', alternatives));
    for (let i = 0; i < Math.min(count, s.max || Infinity); i++) {
      const v = this.build(s.member!, name, stack);
      if (v === undefined) break;
      out.push(v);
    }
    // 再帰を止めたために最小の件数へ届かなければ、値ごと作れなかったことにする
    return out.length < (s.min ?? 0) ? undefined : out;
  }

  private structure(s: Resolved, stack: string[]): Value | undefined {
    const id = s.name ?? '';
    const depth = id ? stack.filter((n) => n === id).length : 0;
    if (depth >= 2) return undefined;
    const inner = id ? [...stack, id] : stack;
    const names = Object.keys(s.members ?? {});
    const out: Tree = {};
    if (s.union && names.length) {
      // 再帰する選択肢を選び続けて値が作れなくなったら、次の選択肢を試す
      for (let i = 0; i < names.length; i++) {
        const pick = this.unions.take(id, names);
        const v = this.build(s.members![pick]!, pick, inner);
        if (v !== undefined) return { [pick]: v };
      }
      return undefined;
    }
    const brief = this.options.requiredOnly || (id !== '' && this.seen.has(id));
    if (id) this.seen.add(id);
    for (const name of names) {
      const ref = s.members![name]!;
      const m = this.model.resolve(ref);
      if (this.options.skip?.(m)) continue;
      const required = s.required?.includes(name);
      if (brief && !required && (this.options.requiredOnly || !isScalar(m))) continue;
      const v = this.build(ref, name, inner);
      if (v !== undefined) out[name] = v;
      else if (required) return undefined;
    }
    return out;
  }
}
