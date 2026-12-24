/** 1 つの操作の引数の一覧と、受け取った文字列から API の入力を作る処理 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { Action } from './argparse.ts';
import { expandUser, expandVariables, type Environment } from './config.ts';
import type { PaginatorConfig } from './data.ts';
import { CliError, paramValidation } from './errors.ts';
import { hyphenate, type OperationModel, type Shape } from './model.ts';
import { loadParamfile, ResourceLoadingError } from './paramfile.ts';
import {
  isDict,
  JSONDecodeError,
  loads,
  parseFloatStrict,
  parseInteger,
  str,
  truthy,
  typeRepr,
  ValueError,
  type Dict,
  type Value,
} from './python.ts';
import { coerce, ShorthandError, ShorthandParser, toFloat, toInteger } from './shorthand.ts';

const INTEGER = { name: 'int', convert: parseInteger };
const FLOAT = { name: 'float', convert: parseFloatStrict };
const CONVERTERS: Record<string, typeof INTEGER | typeof FLOAT | undefined> = {
  long: INTEGER,
  float: FLOAT,
  double: FLOAT,
};
const SKELETONS = ['input', 'output', 'yaml-input'];
const SCALARS = new Set(['string', 'float', 'integer', 'long', 'boolean', 'double', 'blob', 'timestamp']);

interface Common {
  /** `--` を除いた名前 */
  name: string;
  required: boolean;
  /** 「もしかして」の候補に出さない */
  hidden: boolean;
}
export type Argument = Common &
  (
    | { kind: 'member'; member: string; shape: Shape }
    | { kind: 'negative'; positive: string }
    | { kind: 'page'; key: 'StartingToken' | 'PageSize' | 'MaxItems'; type: string }
    | { kind: 'cli-input' }
    | { kind: 'skeleton' }
    | { kind: 'outfile' }
  );

const list = (value: string | string[]): string[] => (Array.isArray(value) ? value : [value]);
const destination = (name: string) => name.replaceAll('-', '_');
export const parameterError = (flag: string, message: string) =>
  paramValidation(`Error parsing parameter '${flag}': ${message}`);

export class ArgumentTable {
  readonly arguments = new Map<string, Argument>();
  /** 本来の引数だが、ページングの引数に隠れたもの */
  private readonly shadowed = new Map<string, Argument>();
  private readonly tokens: string[];

  constructor(
    private readonly operation: OperationModel,
    private readonly paginator: PaginatorConfig | null,
    private readonly env: Environment,
  ) {
    const add = (argument: Argument) => this.arguments.set(argument.name, argument);
    const common = { required: false, hidden: false };
    const { input } = operation;
    for (const [member, shape] of input?.members ?? []) {
      const name = hyphenate(member);
      const required = input!.required.includes(member) && !shape.model.idempotencyToken;
      add({ ...common, kind: 'member', name, required, member, shape });
      if (shape.type === 'boolean') add({ ...common, kind: 'negative', name: `no-${name}`, positive: name });
    }
    this.tokens = paginator
      ? [...list(paginator.input_token), ...(paginator.limit_key ? [paginator.limit_key] : [])]
      : [];
    // 出力先の引数を持つ操作には付かない
    const generated = operation.streamingOutput === null;
    if (generated) {
      add({ ...common, kind: 'cli-input', name: 'cli-input-json' });
      add({ ...common, kind: 'cli-input', name: 'cli-input-yaml' });
    }
    if (paginator) {
      for (const token of this.tokens) {
        const argument = this.arguments.get(hyphenate(token));
        if (argument) argument.hidden = true;
      }
      const limit = paginator.limit_key ? input!.members.get(paginator.limit_key)!.type : 'integer';
      const page = (name: string, key: 'StartingToken' | 'PageSize' | 'MaxItems', type: string) => {
        const existing = this.arguments.get(name);
        if (existing) this.shadowed.set(name, existing);
        add({ ...common, kind: 'page', name, key, type });
      };
      page('starting-token', 'StartingToken', 'string');
      if (paginator.limit_key) page('page-size', 'PageSize', limit);
      page('max-items', 'MaxItems', limit);
    }
    if (generated) add({ ...common, kind: 'skeleton', name: 'generate-cli-skeleton' });
    else add({ ...common, kind: 'outfile', name: 'outfile', required: true });
  }

  /** 設定ファイルに値がある引数は、必須でなくなる */
  relax(configured: (name: string) => boolean): void {
    for (const argument of this.arguments.values()) if (configured(argument.name)) argument.required = false;
  }

  /** `--cli-input-json` などがあれば、必須の引数は無くてよい */
  relaxRequired(args: string[]): void {
    if (this.operation.streamingOutput !== null) return;
    const skeleton = args.indexOf('--generate-cli-skeleton');
    const relaxed =
      args.includes('--cli-input-json') ||
      args.includes('--cli-input-yaml') ||
      (skeleton >= 0 && args[skeleton + 1] !== 'output');
    if (relaxed) for (const argument of this.arguments.values()) argument.required = false;
  }

  actions(): Action[] {
    const out: Action[] = [];
    for (const argument of this.arguments.values()) {
      const { name, required } = argument;
      const base = { flag: `--${name}`, dest: destination(name), nargs: null, required };
      switch (argument.kind) {
        case 'member': {
          const { type } = argument.shape;
          if (type === 'boolean') out.push({ ...base, nargs: 0, constant: true, required: false });
          else out.push({ ...base, nargs: type === 'list' ? '*' : null, type: CONVERTERS[type] });
          break;
        }
        case 'negative':
          out.push({ ...base, dest: destination(argument.positive), nargs: 0, constant: false });
          break;
        case 'page':
          out.push({ ...base, type: argument.type === 'string' ? undefined : INTEGER });
          break;
        case 'outfile':
          out.push({ ...base, flag: null });
          break;
        case 'skeleton':
          out.push({ ...base, nargs: '?', constant: 'input', choices: SKELETONS });
          break;
        default:
          out.push(base);
      }
    }
    out.push({ flag: null, dest: 'help', nargs: '?', required: false });
    return out;
  }

  /** 元のページングの引数を使うなら、自動のページングを止める。戻り値は、続けてよいか */
  checkPaging(values: Map<string, Value>, paginate: boolean): boolean {
    if (!this.paginator) return paginate;
    for (const token of this.tokens) {
      const name = destination(hyphenate(token));
      if (values.get(name) != null && name !== 'start_token' && name !== 'max_items') paginate = false;
    }
    if (paginate) return true;
    const used = ['starting-token', 'page-size', 'max-items'].filter(
      (name) => !this.shadowed.has(name) && truthy(values.get(destination(name))),
    );
    if (used.length > 0) {
      throw paramValidation(
        `Cannot specify --no-paginate along with pagination arguments: ${used.map((name) => `--${name}`).join(', ')}`,
      );
    }
    for (const [name, argument] of this.shadowed) this.arguments.set(name, argument);
    return false;
  }

  /** 応答の本文を書くファイル */
  outfile: string | null = null;

  /** API の入力。warn には標準エラー出力へ出す文を渡す */
  parameters(values: Map<string, Value>, warn: (text: string) => void): Dict {
    const params: Dict = new Map();
    for (const argument of this.arguments.values()) {
      if (argument.kind === 'negative') continue;
      const value = this.load(argument, values.get(destination(argument.name)) ?? null);
      if (value === null) continue;
      if (argument.kind === 'page') {
        if (argument.key === 'MaxItems' && toInteger(value) <= 0n) {
          warn('warning: Non-positive values for --max-items may result in undefined behavior.\n');
        }
        const config = (params.get('PaginationConfig') as Dict | undefined) ?? new Map();
        params.set('PaginationConfig', config.set(argument.key, value));
      } else if (argument.kind === 'outfile') this.outfile = str(value);
      else if (argument.kind === 'member') {
        params.set(argument.member, argument.shape.type === 'boolean' ? value : this.unpack(argument, value));
      }
    }
    return params;
  }

  private load({ name }: Argument, value: Value): Value {
    const single = Array.isArray(value) && value.length === 1 ? value[0]! : value;
    try {
      return loadParamfile(single, this.env) ?? value;
    } catch (error) {
      if (error instanceof ResourceLoadingError) throw parameterError(`--${name}`, error.message);
      throw error;
    }
  }

  private unpack(argument: Argument & { kind: 'member' }, value: Value): Value {
    const flag = `--${argument.name}`;
    const { shape } = argument;
    const sample = Array.isArray(value) && value.length > 0 ? value[0]! : value;
    const looksJson = typeof sample === 'string' && /^\s*[[{]/.test(sample);
    if (looksJson || !supportsShorthand(shape)) return this.unpackValue(shape, value, flag);
    const parser = new ShorthandParser(this.env);
    const parse = (item: Value) => {
      if (typeof item !== 'string') throw new CliError("'in <string>' requires string as left operand, not int");
      return parser.parse(item);
    };
    try {
      const special = this.specialCase(argument, value, parse);
      if (special !== null) return special;
      const parsed = Array.isArray(value) ? value.map(parse) : parse(value);
      coerce(parsed, shape);
      return parsed;
    } catch (error) {
      if (error instanceof ShorthandError) throw parameterError(flag, error.message);
      if (error instanceof ResourceLoadingError) throw new CliError(error.message);
      throw error;
    }
  }

  /** 名前を省いて値だけを並べる、古い書き方 */
  private specialCase(
    { name, shape }: Argument & { kind: 'member' },
    value: Value,
    parse: (item: Value) => Dict,
  ): Value | null {
    if (shape.type === 'list' && shape.member.type === 'structure') {
      const service = this.operation.service.name;
      const wanted = OLD_LISTS[`${service}/${hyphenate(this.operation.name, 'operation')}/${name}`];
      const members = [...shape.member.members.keys()];
      const key = members.length === 1 ? members[0]! : wanted;
      if (!wanted || !key || !members.includes(key)) return null;
      const items = Array.isArray(value) ? value : [...(value as string)];
      if (members.length === 1) return items.map((item) => new Map([[key, item]]));
      const pair = new RegExp(`^\\s*(?:${members.join('|')})\\s*=`);
      const parsed = items.map((item) => (pair.test(item as string) ? parse(item) : new Map([[key, item]])));
      coerce(parsed, shape);
      return parsed;
    }
    const only = shape.type === 'structure' && shape.members.size === 1 ? shape.members.get('Value') : undefined;
    return only?.type === 'string' && typeof value === 'string' && !value.includes('=')
      ? new Map([['Value', value]])
      : null;
  }

  private unpackValue(shape: Shape, value: Value, flag: string): Value {
    if (shape.isDocument || shape.isJsonHeader) return parseJson(value, flag);
    if (SCALARS.has(shape.type)) return this.unpackScalar(shape, value, flag);
    if (shape.type !== 'list') {
      if (typeof value === 'string' && firstCharacter(value) === '{') return parseJson(value, flag);
      throw parameterError(flag, `Invalid JSON:\n${str(value)}`);
    }
    if (typeof value === 'string' && firstCharacter(value) === '[') return parseJson(value, flag);
    if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string' && value[0].trim().startsWith('[')) {
      return parseJson(value[0], flag);
    }
    const items: Value[] =
      typeof value === 'string'
        ? [...value]
        : value instanceof Uint8Array
          ? [...value].map(BigInt)
          : (value as Value[]);
    try {
      return items.map((item) => this.unpackValue(shape.member, item, flag));
    } catch (error) {
      if (error instanceof ValueError || error instanceof TypeError) throw parameterError(flag, str(items[0]!));
      throw error;
    }
  }

  private unpackScalar(shape: Shape, value: Value, flag: string): Value {
    switch (shape.type) {
      case 'integer':
      case 'long':
        return toInteger(value);
      case 'float':
      case 'double':
        return toFloat(value);
      case 'boolean':
        return typeof value === 'string' && value.toLowerCase() === 'false' ? false : truthy(value);
      case 'blob': {
        if (!shape.model.streaming) return value;
        const path = expandUser(expandVariables(str(value), this.env), this.env);
        if (!existsSync(path) || !statSync(path).isFile())
          throw parameterError(flag, 'Blob values must be a path to a file.');
        return new Uint8Array(readFileSync(path));
      }
      default:
        return value;
    }
  }

  /** `--cli-input-json` と `--cli-input-yaml` を足す。コマンドラインで指定した値が優先 */
  mergeInput(params: Dict, values: Map<string, Value>): void {
    const given = ['json', 'yaml'].filter((format) => values.get(`cli_input_${format}`) != null);
    if (given.length === 0) return;
    if (given.length > 1) throw paramValidation('Only one --cli-input- parameter may be specified.');
    const [format] = given;
    const raw = values.get(`cli_input_${format}`)!;
    const loaded = (format === 'json' ? inputJson : inputYaml)(loadParamfile(raw, this.env) ?? (raw as string));
    if (!isDict(loaded)) {
      throw parameterError(`--cli-input-${format}`, `Invalid type: expecting map, received ${typeRepr(loaded)}`);
    }
    for (const [key, value] of loaded) if (!params.has(key)) params.set(key, value);
  }

  usesRawPaging(params: Dict): boolean {
    return this.tokens.some((token) => params.has(token));
  }
}

const OLD_LISTS: Record<string, string> = {
  'firehose/put-record-batch/records': 'Data',
  'workspaces/reboot-workspaces/reboot-workspace-requests': 'WorkspaceId',
  'workspaces/rebuild-workspaces/rebuild-workspace-requests': 'WorkspaceId',
  'workspaces/terminate-workspaces/terminate-workspace-requests': 'WorkspaceId',
  'elb/remove-tags/tags': 'Key',
  'elb/describe-instance-health/instances': 'InstanceId',
  'elb/deregister-instances-from-load-balancer/instances': 'InstanceId',
  'elb/register-instances-with-load-balancer/instances': 'InstanceId',
};

function firstCharacter(value: string): string {
  const trimmed = value.trimStart();
  if (trimmed === '') throw new CliError('string index out of range');
  return trimmed[0]!;
}

function supportsShorthand(shape: Shape): boolean {
  const complex = (type: string) => type === 'structure' || type === 'list' || type === 'map';
  if (!complex(shape.type) || (shape.type === 'list' && !complex(shape.member.type))) return false;
  let end = shape;
  for (const seen = new Set<string>(); (end.type === 'list' || end.type === 'map') && !seen.has(end.name);) {
    seen.add(end.name);
    end = end.type === 'list' ? end.member : end.value;
  }
  return !end.isDocument;
}

function parseJson(value: Value, flag: string): Value {
  const text = value instanceof Uint8Array ? new TextDecoder().decode(value) : (value as string);
  try {
    return loads(text);
  } catch (error) {
    if (error instanceof JSONDecodeError)
      throw parameterError(flag, `Invalid JSON: ${error.message}\nJSON received: ${str(value)}`);
    throw error;
  }
}

const textOf = (raw: string | Uint8Array) => (typeof raw === 'string' ? raw : new TextDecoder().decode(raw));

function inputJson(raw: string | Uint8Array): Value {
  try {
    return loads(textOf(raw));
  } catch (error) {
    if (error instanceof ValueError) throw parameterError('cli-input-json', 'Invalid JSON received.');
    throw error;
  }
}

function inputYaml(raw: string | Uint8Array): Value {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(textOf(raw));
  } catch {
    throw parameterError('cli-input-yaml', 'Invalid YAML received.');
  }
  return fromYaml(parsed);
}

function fromYaml(value: unknown): Value {
  if (Array.isArray(value)) return value.map(fromYaml);
  if (typeof value === 'number' && Number.isInteger(value)) {
    // Bun の YAML は数を number で返すので、これより大きいと元の値が分からない
    if (!Number.isSafeInteger(value))
      throw new CliError('YAML 入力の 2^53 以上の整数にはまだ対応していません。--cli-input-json を使ってください');
    return BigInt(value);
  }
  if (typeof value === 'object' && value !== null) {
    return new Map(Object.entries(value).map(([key, item]) => [key, fromYaml(item)]));
  }
  return (value ?? null) as Value;
}

/** ArgumentGenerator。memberNames は、文字列にメンバーの名前を入れる */
export function skeleton(shape: Shape, memberNames: boolean, stack: string[] = [], name = ''): Value {
  const inner = [...stack, shape.name];
  switch (shape.type) {
    case 'structure':
      if (stack.includes(shape.name)) return new Map();
      return new Map([...shape.members].map(([key, member]) => [key, skeleton(member, memberNames, inner, key)]));
    case 'list':
      return [skeleton(shape.member, memberNames, inner, memberNames ? shape.member.name : '')];
    case 'map':
      return new Map([['KeyName', skeleton(shape.value, memberNames, inner)]]);
    case 'string':
      return memberNames ? name : (shape.enum[0] ?? '');
    case 'integer':
    case 'long':
      return 0n;
    case 'float':
    case 'double':
      return 0;
    case 'boolean':
      return true;
    case 'timestamp':
      return '1970-01-01T00:00:00';
    default:
      return null;
  }
}
