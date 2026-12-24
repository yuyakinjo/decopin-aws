/** 1 回の HTTP のやり取り。送るヘッダーは呼び出し側が全て決める */
import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { Environment } from './config.ts';
import { splitUrl } from './endpoints.ts';
import { CliError, Unsupported } from './errors.ts';
import type { WireResponse } from './protocols/protocol.ts';

/** 応答を受け取れなかった。再試行の対象になる */
export class TransportError extends CliError {}

export interface HttpOptions {
  /** false は証明書を確かめない。文字列は CA の束のファイル */
  verify: boolean | string;
  /** 秒。null は無制限 */
  connectTimeout: number | null;
  readTimeout: number | null;
}

const TLS_ERROR = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO|EPROTO|ERR_OSSL)/;
const CLOSED = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE', 'HPE_INVALID_CONSTANT']);

export function send(
  request: { method: string; url: string; headers: Map<string, string>; body: Uint8Array },
  options: HttpOptions,
  /** 成功の応答の本文を、ためずに `stream` で渡す */
  streaming = false,
): Promise<WireResponse> {
  const { url } = request;
  const secure = splitUrl(url).scheme === 'https';
  const target = hostAndPort(url);
  const ca = typeof options.verify === 'string' ? readBundle(options.verify) : undefined;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (seconds: number | null, message: string) => {
      clearTimeout(timer);
      if (seconds === null) return;
      timer = setTimeout(() => {
        reject(new TransportError(`${message} timeout on endpoint URL: "${url}"`));
        outgoing.destroy();
      }, seconds * 1000);
    };
    const fail = (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new TransportError(describe(error, url)));
    };
    const outgoing = (secure ? https : http).request(
      {
        method: request.method,
        hostname: target.host,
        port: target.port ?? (secure ? 443 : 80),
        // 署名した文字列をそのまま送る。中身の無い `?` は、上流も送るときに落とす
        path: url.slice(url.indexOf('/', url.indexOf('//') + 2)).replace(/\?$/, ''),
        headers: Object.fromEntries(request.headers),
        agent: false,
        ...(secure ? { rejectUnauthorized: options.verify !== false, ...(ca && { ca }) } : {}),
      },
      (incoming) => {
        const status = incoming.statusCode ?? 0;
        const head = { status, ...readHeaders(incoming.rawHeaders) };
        if (streaming) {
          clearTimeout(timer);
          outgoing.off('error', fail);
          outgoing.on('error', () => {}); // 本文の途中の失敗は、読む側が受け取る
          if (status < 300) {
            const stream = readBody(incoming, options.readTimeout, SAVE);
            resolve({ ...head, body: NOTHING, stream: checkLength(stream, head.headers) });
          } else {
            const pool = `AWSHTTP${secure ? 'S' : ''}ConnectionPool(host='${target.host}', port=${target.port ?? (secure ? 443 : 80)})`;
            const reading = {
              size: 65536,
              timedOut: `${pool}: Read timed out.`,
              cut: () => 'Response ended prematurely',
            };
            collect(readBody(incoming, options.readTimeout, reading)).then(
              (body) => resolve({ ...head, body }),
              reject,
            );
          }
          return;
        }
        const chunks: Uint8Array[] = [];
        arm(options.readTimeout, 'Read');
        incoming.on('data', (chunk: Uint8Array) => {
          chunks.push(chunk);
          arm(options.readTimeout, 'Read');
        });
        incoming.on('error', fail);
        incoming.on('aborted', () => fail(Object.assign(new Error('aborted'), { code: 'ECONNRESET' })));
        incoming.on('end', () => {
          clearTimeout(timer);
          resolve({ ...head, body: new Uint8Array(Buffer.concat(chunks)) });
        });
      },
    );
    outgoing.removeHeader('Connection'); // 上流は送らない
    outgoing.on('socket', (socket) => {
      const ready = secure ? 'secureConnect' : 'connect';
      if (socket.connecting) socket.once(ready, () => arm(options.readTimeout, 'Read'));
      else arm(options.readTimeout, 'Read');
    });
    outgoing.on('error', fail);
    arm(options.connectTimeout, 'Connect');
    outgoing.end(request.body);
  });
}

/** 同じ名前のヘッダーは、最初の書き方の名前で 1 つにまとめる */
function readHeaders(raw: string[]): Pick<WireResponse, 'headers' | 'headerNames'> {
  const headers = new Map<string, string>();
  const headerNames = new Map<string, string>();
  for (let at = 0; at < raw.length; at += 2) {
    const [name, value] = [raw[at]!, raw[at + 1]!];
    const key = name.toLowerCase();
    const previous = headers.get(key);
    headers.set(key, previous === undefined ? value : `${previous}, ${value}`);
    if (previous === undefined) headerNames.set(key, name);
  }
  return { headers, headerNames };
}

const NOTHING = new Uint8Array();

/** 本文の読み方。上流は、保存する応答とエラーの応答とで、使う関数も失敗の文も違う */
interface Reading {
  /** 1 回に読む大きさ */
  size: number;
  timedOut: string;
  /** chunked の途中で切れたときの文。引数は、渡していない残りの大きさ */
  cut: (pending: number) => string;
}
/** awscli/customizations/streamingoutputarg.py */
const SAVE: Reading = {
  size: 32768,
  timedOut: 'Read timeout on endpoint URL: "None"',
  // 塊の途中で切れたとき、上流の数はその塊を含まない。塊の境目は node:http から分からない
  cut: (pending) => {
    const reason = `IncompleteRead(${pending} bytes read)`;
    return `('Connection broken: ${reason}', ${reason})`;
  },
};

/**
 * 本文を `size` ずつ渡す。途中で失敗したら、`size` に満たない残りは上流と同じく捨てる。
 * 長さの宣言より短く終わったことは、上流と同じく、ここでは失敗にしない。
 */
async function* readBody(
  incoming: http.IncomingMessage,
  timeout: number | null,
  { size, timedOut, cut }: Reading,
): AsyncGenerator<Uint8Array> {
  // 読み取り用の反復子は、接続が切れた時点で未読の分を捨てるので使わない
  const queue: Uint8Array[] = [];
  let state: 'open' | 'done' | 'broken' = 'open';
  let wake = () => {};
  const finish = (next: 'done' | 'broken') => {
    if (state === 'open') state = next;
    wake();
  };
  incoming.on('data', (chunk: Uint8Array) => {
    queue.push(chunk);
    wake();
  });
  incoming.on('end', () => finish(incoming.complete ? 'done' : 'broken'));
  for (const event of ['error', 'aborted', 'close']) incoming.on(event, () => finish('broken'));

  let pending: Uint8Array = NOTHING;
  try {
    for (;;) {
      if (queue.length > 0) {
        pending = Buffer.concat([pending, ...queue.splice(0)]);
        for (; pending.length >= size; pending = pending.subarray(size)) yield pending.subarray(0, size);
      } else if (state === 'open') {
        if (!(await waitFor((resolve) => (wake = resolve), timeout))) throw new CliError(timedOut);
      } else break;
    }
    if (state === 'broken' && /chunked/i.test(incoming.headers['transfer-encoding'] ?? ''))
      throw new CliError(cut(pending.length));
    if (pending.length > 0) yield pending;
  } finally {
    incoming.destroy();
  }
}

/** 時間内に起きれば true */
function waitFor(start: (resolve: () => void) => void, seconds: number | null): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = seconds === null ? undefined : setTimeout(() => resolve(false), seconds * 1000);
    start(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** 上流は、読み終えて書き出した後で長さを確かめる */
async function* checkLength(body: AsyncIterable<Uint8Array>, headers: Map<string, string>): AsyncGenerator<Uint8Array> {
  let received = 0;
  for await (const chunk of body) {
    received += chunk.length;
    yield chunk;
  }
  const expected = headers.get('content-length');
  if (expected !== undefined && received !== Number(expected))
    throw new CliError(`${received} read, but total bytes expected is ${expected}.`);
}

async function collect(body: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return new Uint8Array(Buffer.concat(chunks));
}

/** WHATWG の URL は `sync-127.0.0.1` のようなホスト名を断るので使わない */
function hostAndPort(url: string): { host: string; port: number | null } {
  const [, host, port] = /^(?:.*@)?(.*?)(?::(\d*))?$/.exec(splitUrl(url).authority)!;
  return { host: host!.replace(/^\[|\]$/g, ''), port: port ? Number(port) : null };
}

function readBundle(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new CliError(`Could not find a suitable TLS CA certificate bundle, invalid path: ${path}`);
  }
}

function describe(error: NodeJS.ErrnoException, url: string): string {
  const code = error.code ?? '';
  if (TLS_ERROR.test(code) || /certificate/i.test(error.message))
    return `SSL validation failed for ${url} ${error.message}`;
  if (CLOSED.has(code)) return `Connection was closed before we received a valid response from endpoint URL: "${url}".`;
  return `Could not connect to the endpoint URL: "${url}"`;
}

/** プロキシは未対応。黙って直接つながず、止める */
export function rejectProxy(url: string, env: Environment): void {
  const { scheme } = splitUrl(url);
  const proxy = env[`${scheme}_proxy`] ?? env[`${scheme.toUpperCase()}_PROXY`] ?? env.all_proxy ?? env.ALL_PROXY;
  if (!proxy) return;
  const host = hostAndPort(url).host.toLowerCase();
  const bypass = (env.no_proxy ?? env.NO_PROXY ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/^\./, ''))
    .filter(Boolean);
  if (bypass.some((entry) => entry === '*' || host === entry || host.endsWith(`.${entry}`))) return;
  throw new Unsupported('プロキシ経由の通信');
}
