/** 1 つの API の操作を、引数の解析から出力まで実行する (awscli/clidriver.py の ServiceOperation) */
import { closeSync, openSync, writeSync } from 'node:fs';
import { ArgumentParser, USAGE } from './argparse.ts';
import { ArgumentTable, skeleton } from './args.ts';
import { Client } from './client.ts';
import type { Settings } from './config.ts';
import { loadCredentials } from './credentials.ts';
import { rejectCommand } from './customizations.ts';
import { dataName, loadService, type PaginatorConfig } from './data.ts';
import { CliError, configurationError, EXIT, Unsupported } from './errors.ts';
import { GLOBAL_NAMES, type Globals } from './globals.ts';
import type { OperationModel, Shape } from './model.ts';
import { format, type FormatOptions, type Sink } from './output/format.ts';
import { Pager, type Io } from './output/stream.ts';
import { Pages } from './paginate.ts';
import { osError } from './paramfile.ts';
import type { ParseOptions } from './protocols/protocol.ts';
import {
  base64Decode,
  closeMatches,
  dumps,
  isDict,
  str,
  stringRepr,
  truthy,
  ValueError,
  type Dict,
  type Value,
} from './python.ts';
import { toInteger } from './shorthand.ts';
import { parseTimestamp } from './time.ts';

export interface Session {
  globals: Globals;
  settings: Settings;
  io: Io;
}

export const USER_AGENT = 'decopin-aws/0.0.0';

/** 使い方を先に出す、知らない引数の誤り */
export class UnknownOptions extends CliError {
  readonly usage = `\nusage: ${USAGE}\n`;

  constructor(unknown: string[], candidates: string[]) {
    const hints = new Set<string>();
    for (const arg of unknown) {
      if (!arg.startsWith('--')) continue;
      const name = arg.slice(2).split('=', 1)[0]!;
      for (const match of closeMatches(name, candidates, 3, 0.8)) hints.add(`  * --${match} (instead of --${name})`);
    }
    const hint = hints.size > 0 ? `\n\nMaybe you meant:\n${[...hints].join('\n')}` : '';
    super(`Unknown options: ${unknown.join(', ')}${hint}`, EXIT.usage);
  }
}

export function formatOptions(color: string, io: Io, throughPager: boolean): Omit<FormatOptions, 'query'> {
  const colored = color === 'on' || (color === 'auto' && io.tty);
  return { table: { color: colored, terminalWidth: io.columns }, resetAfterWrite: colored && !throughPager };
}

function parseOptions(settings: Settings): ParseOptions {
  let name = 'iso8601';
  try {
    name = settings.get('cli_timestamp_format')!;
  } catch {
    // プロファイルが無いことは、後で別の場所が報告する
  }
  if (name !== 'wire' && name !== 'iso8601') {
    throw configurationError(`Unknown cli_timestamp_format value: ${name}, valid values are "wire" or "iso8601"`);
  }
  return {
    timestamp: name === 'wire' ? (value) => value : (value) => parseTimestamp(value).isoformat(),
    blob: (value) => value,
  };
}

/** 入力の blob を base64 で受け取るか */
function decodesBlobs({ globals, settings }: Session): boolean {
  const name = globals.binaryFormat ?? settings.get('cli_binary_format')!;
  if (name !== 'base64' && name !== 'raw-in-base64-out') throw new CliError(stringRepr(name));
  return name === 'base64';
}

function decodeBlobs(value: Value, shape: Shape): Value {
  switch (shape.type) {
    case 'structure': {
      if (!isDict(value)) return value;
      const { members } = shape;
      return new Map(
        [...value].map(([key, item]) => [key, members.has(key) ? decodeBlobs(item, members.get(key)!) : item]),
      );
    }
    case 'list':
      return Array.isArray(value) ? value.map((item) => decodeBlobs(item, shape.member)) : value;
    case 'map':
      return isDict(value) ? new Map([...value].map(([key, item]) => [key, decodeBlobs(item, shape.value)])) : value;
    case 'blob':
      if (typeof value !== 'string') return value;
      try {
        return base64Decode(value);
      } catch (error) {
        if (error instanceof ValueError) throw new CliError(`Invalid base64: "${value}"`);
        throw error;
      }
    default:
      return value;
  }
}

/** 続きの場所にバイナリのキーがあると、応答のままでは二重に符号化される (customizations/dynamodb/paginatorfix.py) */
function decodeLastEvaluatedKey(response: Dict): void {
  const key = response.get('LastEvaluatedKey');
  if (!isDict(key)) return;
  for (const value of key.values()) {
    if (isDict(value) && value.has('B')) value.set('B', base64Decode(value.get('B') as string));
  }
}

export async function runOperation(command: string, name: string, args: string[], session: Session): Promise<void> {
  const { globals, settings, io } = session;
  const parse = parseOptions(settings);
  const decodes = decodesBlobs(session);
  const { model, paginators } = loadService(dataName(command))!;
  const operation = model.operation(name);
  const paginator = paginators[name] ?? null;

  const table = new ArgumentTable(operation, paginator, settings.env);
  const emr = command === 'emr' ? settings.profile.get('emr') : undefined;
  if (emr instanceof Map) table.relax((argument) => emr.has(argument.replaceAll('-', '_')));
  table.relaxRequired(args);
  const { values, rest } = new ArgumentParser(table.actions()).parse(args);
  const extra = values.get('help');
  if (extra === 'help') throw new Unsupported('help');
  if (truthy(extra)) rest.push(extra as string);
  if (rest.length > 0) {
    const names = [...table.arguments.values()].filter((argument) => !argument.hidden).map((argument) => argument.name);
    throw new UnknownOptions(rest, [...names, ...GLOBAL_NAMES]);
  }

  let paginate = table.checkPaging(values, globals.paginate);
  const params = table.parameters(values, (text) => io.stderr.write(text));
  table.mergeInput(params, values);
  if (table.usesRawPaging(params)) paginate = false;

  const kind = values.get('generate_cli_skeleton');
  if (kind === 'yaml-input') throw new Unsupported('--generate-cli-skeleton yaml-input');
  if (kind === 'input') {
    const sample = operation.input ? skeleton(operation.input, false) : new Map();
    io.stdout.write(`${dumps(sample, { indent: 4 })}\n`);
    await io.stdout.flush();
    return;
  }

  if (kind !== 'output') rejectCommand(command, globals);

  const client = new Client(model, settings, {
    region: globals.region,
    endpointUrl: globals.endpointUrl,
    signed: globals.sign,
    credentials: globals.sign && kind !== 'output' ? await loadCredentials(settings) : null,
    http: { ...globals.timeouts, verify: globals.verify ?? settings.get('ca_bundle') ?? true },
    parse,
    userAgent: USER_AGENT,
    stub: kind === 'output' ? sampleOutput : undefined,
  });
  const fetch = async (input: Dict) => {
    const decoded = decodes && operation.input ? (decodeBlobs(input, operation.input) as Dict) : input;
    const response = await client.call(name, decoded, (body) => saveBody(body, table.outfile!));
    if (command === 'dynamodb' && globals.paginate) decodeLastEvaluatedKey(response);
    return response;
  };
  const paged = paginator && paginate && kind !== 'output';
  await display(name, paged ? pages(fetch, paginator, operation, params) : await fetch(params), session);
}

async function saveBody(body: AsyncIterable<Uint8Array>, path: string): Promise<void> {
  const chunks = body[Symbol.asyncIterator]();
  let file: number;
  try {
    file = openSync(path, 'w');
  } catch (error) {
    await chunks.return?.();
    throw new CliError(`${osError(error)}: ${stringRepr(path)}`);
  }
  try {
    for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
      for (let at = 0; at < next.value.length;) at += writeSync(file, next.value, at);
    }
  } finally {
    closeSync(file);
    await chunks.return?.();
  }
}

const sampleOutput = ({ output }: OperationModel): Dict => (output ? (skeleton(output, true) as Dict) : new Map());

function pages(
  fetch: (params: Dict) => Promise<Dict>,
  config: PaginatorConfig,
  operation: OperationModel,
  params: Dict,
): Pages {
  const given = params.get('PaginationConfig');
  params.delete('PaginationConfig');
  const option = (name: string): Value => (isDict(given) ? (given.get(name) ?? null) : null);
  let pageSize = option('PageSize');
  if (pageSize !== null) {
    if (!config.limit_key) {
      throw new CliError(
        'Error during pagination: PageSize parameter is not supported for the pagination interface for this operation.',
      );
    }
    const { type } = operation.input!.members.get(config.limit_key)!;
    pageSize = type === 'string' ? str(pageSize) : toInteger(pageSize);
  }
  const maxItems = option('MaxItems');
  const startingToken = option('StartingToken');
  return new Pages(fetch, config, params, {
    pageSize,
    maxItems: maxItems === null ? null : Number(toInteger(maxItems)),
    startingToken: startingToken === null ? null : str(startingToken),
  });
}

async function display(title: string, response: Dict | Pages, { globals, settings, io }: Session): Promise<void> {
  const name = globals.output ?? settings.get('output')!;
  const command = io.tty && globals.pager ? settings.pager : '';
  const pager = command ? new Pager(command, io.env) : null;
  const sink: Sink = pager ?? io.stdout;
  try {
    const options = { ...formatOptions(globals.color, io, pager !== null), query: globals.query };
    await format(name, title, response, options, sink);
  } finally {
    await pager?.close();
  }
}
