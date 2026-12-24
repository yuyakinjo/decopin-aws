/** 引数の値としての `file://` と `fileb://` */
import { readFileSync, statSync } from 'node:fs';
import { expandUser, expandVariables, type Environment } from './config.ts';
import type { Value } from './python.ts';

export class ResourceLoadingError extends Error {}

const REASONS: Record<string, string> = {
  ENOENT: '[Errno 2] No such file or directory',
  EACCES: '[Errno 13] Permission denied',
  EISDIR: '[Errno 21] Is a directory',
  ENOTDIR: '[Errno 20] Not a directory',
  ENAMETOOLONG: '[Errno 63] File name too long',
};

/** Python の OSError と同じ理由の文 */
export const osError = (error: unknown): string =>
  REASONS[(error as NodeJS.ErrnoException).code ?? ''] ?? (error as Error).message;

/** 対象の書き方でなければ null */
export function loadParamfile(value: Value, env: Environment): string | Uint8Array | null {
  if (typeof value !== 'string') return null;
  const prefix = ['file://', 'fileb://'].find((p) => value.startsWith(p));
  if (!prefix) return null;
  const path = expandVariables(expandUser(value.slice(prefix.length), env), env);
  let bytes: Uint8Array;
  try {
    if (statSync(path).isDirectory()) throw Object.assign(new Error(), { code: 'EISDIR' });
    bytes = new Uint8Array(readFileSync(path));
  } catch (error) {
    throw new ResourceLoadingError(`Unable to load paramfile ${value}: ${osError(error)}: '${path}'`);
  }
  if (prefix === 'fileb://') return bytes;
  try {
    // テキストとして開くので、改行は \n にそろう
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n?/g, '\n');
  } catch {
    throw new ResourceLoadingError(
      `Unable to load paramfile (${path}), text contents could not be decoded.  If this is a binary file, please use the fileb:// prefix instead of the file:// prefix.`,
    );
  }
}
