/** botocore のサービス定義 (service-2.json) を読む */

export interface ShapeReference {
  shape: string;
  [trait: string]: unknown;
}

export interface ShapeModel {
  type: string;
  members?: Record<string, ShapeReference>;
  member?: ShapeReference;
  key?: ShapeReference;
  value?: ShapeReference;
  required?: string[];
  /** `0.0` のように整数と等しい小数は、書き方を残すため文字列で持つ (data.ts) */
  min?: number | string;
  max?: number;
  enum?: string[];
  locationName?: string;
  location?: string;
  payload?: string;
  streaming?: boolean;
  timestampFormat?: string;
  eventstream?: boolean;
  jsonvalue?: boolean;
  hostLabel?: boolean;
  idempotencyToken?: boolean;
  exception?: boolean;
  error?: { code?: string; httpStatusCode?: number };
  retryable?: { throttling?: boolean };
  document?: boolean;
  union?: boolean;
  contextParam?: { name: string };
  [trait: string]: unknown;
}

export interface OperationData {
  name: string;
  http?: { method?: string; requestUri?: string };
  input?: ShapeReference;
  output?: ShapeReference;
  errors?: ShapeReference[];
  endpoint?: { hostPrefix?: string };
  auth?: string[];
  authtype?: string;
  unsignedPayload?: boolean;
  deprecated?: boolean;
  endpointdiscovery?: { required?: boolean };
  endpointoperation?: boolean;
  requestcompression?: { encodings: string[] };
  httpChecksum?: Record<string, unknown>;
  httpChecksumRequired?: boolean;
  staticContextParams?: Record<string, { value: boolean | string | string[] }>;
  operationContextParams?: Record<string, { path: string }>;
}

export interface ServiceData {
  metadata: {
    endpointPrefix: string;
    protocol: string;
    protocols?: string[];
    serviceId: string;
    signingName?: string;
    signatureVersion?: string;
    auth?: string[];
    targetPrefix?: string;
    jsonVersion?: string;
    apiVersion?: string;
    awsQueryCompatible?: unknown;
    [key: string]: unknown;
  };
  operations: Record<string, OperationData>;
  shapes: Record<string, ShapeModel>;
}

export class Shape {
  private memberCache: Map<string, Shape> | null = null;
  constructor(
    readonly name: string,
    /** 参照側の属性で上書きした後の定義 */
    readonly model: ShapeModel,
    private readonly service: ServiceModel,
  ) {}

  get type(): string {
    return this.model.type;
  }
  get members(): Map<string, Shape> {
    this.memberCache ??= new Map(
      Object.entries(this.model.members ?? {}).map(([name, reference]) => [name, this.service.resolve(reference)]),
    );
    return this.memberCache;
  }
  get member(): Shape {
    return this.service.resolve(this.model.member!);
  }
  get key(): Shape {
    return this.service.resolve(this.model.key!);
  }
  get value(): Shape {
    return this.service.resolve(this.model.value!);
  }
  get required(): string[] {
    return this.model.required ?? [];
  }
  get enum(): string[] {
    return this.model.enum ?? [];
  }
  get isDocument(): boolean {
    return this.type === 'structure' && this.model.document === true;
  }
  get isUnion(): boolean {
    return this.type === 'structure' && this.model.union === true;
  }
  /** JSON の値を base64 にして載せるヘッダー */
  get isJsonHeader(): boolean {
    return this.type === 'string' && this.model.jsonvalue === true && this.model.location === 'header';
  }
  get errorCode(): string | null {
    return this.model.exception ? (this.model.error?.code ?? this.name) : null;
  }
  /** 通信で使う名前 */
  serializedName(fallback: string): string {
    return this.model.locationName ?? fallback;
  }
  get eventStreamMember(): string | null {
    if (this.type !== 'structure') return null;
    for (const [name, member] of this.members) if (member.model.eventstream) return name;
    return null;
  }
}

export class ServiceModel {
  private readonly operationCache = new Map<string, OperationModel>();
  private errorCache: Map<string, Shape> | null = null;
  constructor(
    readonly data: ServiceData,
    /** botocore のデータの置き場所の名前 */
    readonly name: string,
  ) {}

  get metadata(): ServiceData['metadata'] {
    return this.data.metadata;
  }
  get signingName(): string {
    return this.metadata.signingName ?? this.metadata.endpointPrefix;
  }
  get serviceId(): string {
    return this.metadata.serviceId;
  }
  /** イベント名や再試行の特例に使う形 (`Cognito Identity` → `cognito-identity`) */
  get hyphenizedId(): string {
    return this.serviceId.replaceAll(' ', '-').toLowerCase();
  }

  shape(name: string): Shape {
    const model = this.data.shapes[name];
    if (!model) throw new Error(`モデルに ${name} が無い (${this.name})`);
    return new Shape(name, model, this);
  }

  resolve(reference: ShapeReference): Shape {
    const { shape, ...traits } = reference;
    const model = this.data.shapes[shape];
    if (!model) throw new Error(`モデルに ${shape} が無い (${this.name})`);
    return new Shape(shape, Object.keys(traits).length === 0 ? model : { ...model, ...traits }, this);
  }

  operation(name: string): OperationModel {
    let operation = this.operationCache.get(name);
    if (!operation) {
      const data = this.data.operations[name];
      if (!data) throw new Error(`モデルに操作 ${name} が無い (${this.name})`);
      operation = new OperationModel(name, data, this);
      this.operationCache.set(name, operation);
    }
    return operation;
  }

  errorShape(code: string | null | undefined): Shape | null {
    if (!this.errorCache) {
      this.errorCache = new Map();
      for (const [name, model] of Object.entries(this.data.shapes)) {
        if (!model.exception) continue;
        const shape = this.shape(name);
        this.errorCache.set(shape.errorCode!, shape);
      }
    }
    return (code != null && this.errorCache.get(code)) || null;
  }
}

/** モデルの auth と、署名の種類の対応 (先にあるものを優先) */
const AUTH_TYPES: Record<string, string> = {
  'aws.auth#sigv4': 'v4',
  'aws.auth#sigv4a': 'v4a',
  'smithy.api#httpBearerAuth': 'bearer',
  'smithy.api#noAuth': 'none',
};

/** `aws.auth#sigv4` を設定ファイルの書き方 (`sigv4`) にそろえた表 */
const PREFERENCES = new Map(Object.entries(AUTH_TYPES).map(([scheme, type]) => [scheme.split('#')[1]!, type]));

export function resolveAuthType(schemes: string[]): string {
  const first = schemes[0]!;
  const type = AUTH_TYPES[first];
  if (!type) throw new Error(`Unknown Signature Version: ${first}.`);
  return type;
}

/** auth_scheme_preference (カンマ区切り) をモデルの宣言より優先する */
export function resolveAuthPreference(preferences: string[], schemes: string[]): string {
  const supported = schemes.map((scheme) => scheme.split('#').at(-1)!);
  for (const scheme of [...preferences, ...supported]) {
    const type = PREFERENCES.get(scheme);
    if (type && supported.includes(scheme)) return type;
  }
  throw new Error(`Unsupported signature version: ${schemes.join(', ')}`);
}

export class OperationModel {
  readonly input: Shape | null;
  readonly output: Shape | null;
  constructor(
    readonly name: string,
    readonly data: OperationData,
    readonly service: ServiceModel,
  ) {
    this.input = data.input ? service.resolve(data.input) : null;
    this.output = data.output ? service.resolve(data.output) : null;
  }

  get authType(): string | null {
    return this.data.auth?.length ? resolveAuthType(this.data.auth) : (this.data.authtype ?? null);
  }
  /** 応答の本文をファイルへ書くメンバー */
  get streamingOutput(): string | null {
    const payload = this.output?.model.payload;
    return payload !== undefined && this.output!.members.get(payload)!.type === 'blob' ? payload : null;
  }
  get idempotencyMembers(): string[] {
    return this.input ? [...this.input.members].filter(([, m]) => m.model.idempotencyToken).map(([name]) => name) : [];
  }
  /** この操作が返すと宣言しているエラーのうち、コードが一致するもの */
  errorShape(code: string): Shape | null {
    return (this.data.errors ?? []).map((e) => this.service.resolve(e)).find((s) => s.errorCode === code) ?? null;
  }
}

const SPECIAL_NAMES: Record<string, string> = {
  CreateCachediSCSIVolume: 'create-cached-iscsi-volume',
  DescribeCachediSCSIVolumes: 'describe-cached-iscsi-volumes',
  DescribeStorediSCSIVolumes: 'describe-stored-iscsi-volumes',
  CreateStorediSCSIVolume: 'create-stored-iscsi-volume',
  ListHITsForQualificationType: 'list-hits-for-qualification-type',
  UpdateOTelEnrichment: 'update-otel-enrichment',
};
/** 上流の表は、これらの語を 1 語として扱うために操作名を 1 件ずつ並べている */
const SPECIAL_WORDS: [RegExp, string][] = [
  [/PartiQL/, 'Partiql'],
  [/WhatsApp/, 'Whatsapp'],
];

/**
 * xform_name。`ListTables` → `list-tables`。
 * 特例は操作名にだけ効くので、引数名には operation を渡さない。
 */
export function hyphenate(name: string, kind: 'operation' | 'member' = 'member'): string {
  if (name.includes('-')) return name;
  let text = name;
  if (kind === 'operation') {
    const special = SPECIAL_NAMES[name];
    if (special) return special;
    for (const [pattern, word] of SPECIAL_WORDS) text = text.replace(pattern, word);
  }
  const plural = /[A-Z]{2,}s$/.exec(text);
  if (plural) text = `${text.slice(0, -plural[0].length)}-${plural[0].toLowerCase()}`;
  return text
    .replace(/(.)([A-Z][a-z]+)/gs, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();
}
