/** 失敗を標準エラー出力に書き、終了コードを決める (awscli/errorhandler.py) */
import type { Settings } from '../config.ts';
import { CliError, ClientError, EXIT } from '../errors.ts';
import { isDict, str, type Dict, type Value } from '../python.ts';
import { format, type FormatOptions, type Sink } from './format.ts';

const FORMATS = ['legacy', 'json', 'yaml', 'text', 'table', 'enhanced'];
const MAX_INLINE = 5;

const writeError = (sink: Sink, message: string) =>
  sink.write(`\naws: [ERROR]:${message ? ` ${message.trim()}` : ''}\n`);

export interface ErrorContext {
  explicitFormat: string | null;
  settings: Settings;
  format: Omit<FormatOptions, 'query'>;
}

export async function reportError(error: Error, sink: Sink, context: ErrorContext): Promise<number> {
  const exit = error instanceof ClientError ? EXIT.client : error instanceof CliError ? error.exit : EXIT.general;
  const info = describe(error);
  if (!info || !(await writeStructured(info, error, sink, context))) writeError(sink, error.message);
  await sink.flush();
  return exit;
}

/** 形式に沿って出せる失敗の中身。それ以外の失敗は文面だけを出す */
function describe(error: Error): Dict | null {
  if (error instanceof CliError) {
    return error.code === null
      ? null
      : new Map([
          ['Code', error.code],
          ['Message', error.message],
        ]);
  }
  if (!(error instanceof ClientError)) return null;
  const modeled = new Set([...error.fields].map((name) => name.toLowerCase()));
  const info: Dict = new Map(error.response.get('Error') as Dict);
  for (const [key, value] of error.response) {
    if (!['Error', 'ResponseMetadata', 'Code', 'Message'].includes(key) && !info.has(key)) info.set(key, value);
  }
  // モデルに無いフィールドには、見せるべきでないものがあり得る
  for (const key of [...info.keys()]) if (!modeled.has(key.toLowerCase())) info.delete(key);
  return info.size > 0 ? info : null;
}

async function writeStructured(info: Dict, error: Error, sink: Sink, context: ErrorContext): Promise<boolean> {
  let name: string;
  try {
    name = (context.explicitFormat || context.settings.get('cli_error_format') || 'enhanced').toLowerCase();
  } catch {
    return false; // プロファイルが無い
  }
  if (name === 'legacy') return false;
  if (!FORMATS.includes(name) || name === 'enhanced') {
    const prefix = error instanceof ClientError ? '' : `An error occurred (${info.get('Code')}): `;
    writeError(sink, prefix + error.message);
    writeDetails(info, sink);
    return true;
  }
  await format(name, 'error', info, { ...context.format, query: null }, sink);
  return true;
}

const isSimple = (value: Value) => value === null || ['string', 'bigint', 'number', 'boolean'].includes(typeof value);

function inline(value: Value): string | null {
  if (isSimple(value)) return str(value);
  if (Array.isArray(value) && value.length < MAX_INLINE && value.every(isSimple))
    return `[${value.map(str).join(', ')}]`;
  if (isDict(value) && value.size < MAX_INLINE && [...value.values()].every(isSimple)) {
    return `{${[...value].map(([key, item]) => `${key}: ${str(item)}`).join(', ')}}`;
  }
  return null;
}

function writeDetails(info: Dict, sink: Sink): void {
  const details = [...info].filter(([key]) => !['code', 'message'].includes(key.toLowerCase()));
  if (details.length === 0) return;
  sink.write('\nAdditional error details:\n');
  let complex = false;
  for (const [key, value] of details) {
    const text = inline(value);
    complex ||= text === null;
    sink.write(`${key}: ${text ?? '<complex value>'}\n`);
  }
  if (complex) {
    sink.write('Use "--cli-error-format json" or another error format to see the full details.\n');
  }
}
