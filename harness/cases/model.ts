import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface Shape {
  type: string;
  members?: Record<string, Ref>;
  required?: string[];
  member?: Ref;
  key?: Ref;
  value?: Ref;
  enum?: string[];
  min?: number;
  max?: number;
  union?: boolean;
  document?: boolean;
  flattened?: boolean;
  streaming?: boolean;
  eventstream?: boolean;
  payload?: string;
  exception?: boolean;
  error?: { code?: string; httpStatusCode?: number; senderFault?: boolean };
  timestampFormat?: string;
}

/** 型への参照。`shape` が無ければ、その場に書かれた型 (カスタマイズが作った引数)。 */
export interface Ref extends Partial<Shape> {
  shape?: string;
  location?: string;
  locationName?: string;
  jsonvalue?: boolean;
  xmlAttribute?: boolean;
  xmlNamespace?: { prefix?: string; uri: string } | string;
  resultWrapper?: string;
  eventpayload?: boolean;
  eventheader?: boolean;
  contextParam?: { name: string };
}

/** 参照先の型と、参照側の指定を合わせたもの。上流の ShapeResolver と同じく、参照側を優先する。 */
export type Resolved = Shape & Ref & { name?: string };

export interface Operation {
  name: string;
  input?: Ref;
  output?: Ref;
  errors?: Ref[];
  http?: { responseCode?: number };
  endpointdiscovery?: { required?: boolean };
  endpointoperation?: boolean;
  httpChecksum?: { responseAlgorithms?: string[] };
}

export interface Pagination {
  input_token: string | string[];
  output_token: string | string[];
  result_key: string | string[];
  limit_key?: string;
  more_results?: string;
}

export interface Acceptor {
  matcher: 'path' | 'pathAll' | 'pathAny' | 'status' | 'error';
  argument?: string;
  expected: unknown;
  state: 'success' | 'failure' | 'retry';
}

export class ServiceModel {
  constructor(
    readonly name: string,
    readonly operations: Record<string, Operation>,
    readonly shapes: Record<string, Shape>,
    readonly pagination: Record<string, Pagination> = {},
    readonly waiters: Record<string, { acceptors: Acceptor[] }> = {},
    /** 署名ではなく、sso login などで得たトークンで認証する */
    readonly bearer = false,
  ) {}

  resolve(ref: Ref): Resolved {
    if (!ref.shape) return ref as Resolved;
    const shape = this.shapes[ref.shape];
    if (!shape) throw new Error(`${this.name}: 型がありません: ${ref.shape}`);
    // jsonvalue が効くのはヘッダーだけ。本文のメンバーに付いていても、aws はただの文字列として扱う
    return { ...shape, ...ref, name: ref.shape, jsonvalue: ref.jsonvalue && ref.location === 'header' };
  }
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 上流の deep_merge と同じ。 */
function merge(base: Json, extra: Json): void {
  for (const [k, v] of Object.entries(extra)) {
    if (isObject(base[k]) && isObject(v)) merge(base[k], v);
    else base[k] = v;
  }
}

/** aws-cli のソースから、sdk-extras を合成した API 定義を読む。 */
export async function loadService(source: string, name: string): Promise<ServiceModel> {
  const base = join(source, 'awscli/botocore/data', name);
  const versions = (await readdir(base, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const load = async (kind: string): Promise<Json | undefined> => {
    // 上流と同じく、その種類の定義がある最新の版を使う
    for (const version of versions.toReversed()) {
      const file = Bun.file(join(base, version, `${kind}.json`));
      if (!(await file.exists())) continue;
      const model = (await file.json()) as Json;
      const extras = Bun.file(join(base, version, `${kind}.sdk-extras.json`));
      if (await extras.exists()) merge(model, ((await extras.json()) as { merge?: Json }).merge ?? {});
      return model;
    }
    return undefined;
  };
  const [service, pages, waiters] = await Promise.all([load('service-2'), load('paginators-1'), load('waiters-2')]);
  if (!service) throw new Error(`API 定義がありません: ${name}`);
  return new ServiceModel(
    name,
    service.operations as Record<string, Operation>,
    service.shapes as Record<string, Shape>,
    pages?.pagination as Record<string, Pagination> | undefined,
    waiters?.waiters as Record<string, { acceptors: Acceptor[] }> | undefined,
    (service.metadata as Json).signatureVersion === 'bearer',
  );
}
