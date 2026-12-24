/** 127.0.0.1 のスタブと、空から作った環境。AWS にも、利用者の設定にも触れない */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Case, Reply } from './cases.ts';

const CONFIG = `[default]
region = us-west-2
[profile text]
region = eu-west-1
output = text
[profile wire]
region = us-east-1
cli_timestamp_format = wire
cli_binary_format = raw-in-base64-out
[profile badts]
cli_timestamp_format = zzz
[profile emr]
emr =
  service_role = r
  cluster_id = j-1
`;

/** 時刻を地方時で出す動きも比べるため、UTC にしない */
export const TIME_ZONE = 'Asia/Tokyo';

export interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface Result {
  code: number;
  out: string;
  err: string;
  requests: Seen[];
  /** `Case.saves` のファイルの中身。作られなければ null */
  saved?: string | null;
}

/** 文字として読めないものは、base64 で比べる */
function readable(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return `base64:${Buffer.from(bytes).toString('base64')}`;
  }
}

/** 実行のたびに変わる値と、比べないと決めた User-Agent */
const VOLATILE = ['user-agent', 'x-amz-date', 'amz-sdk-invocation-id', 'host'];

export class Stub {
  readonly home = mkdtempSync(join(tmpdir(), 'decopin-aws-'));
  private readonly sessions = new Map<string, { seen: Seen[]; replies: Reply[] }>();
  private readonly server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request) => this.answer(request) });

  constructor() {
    mkdirSync(join(this.home, '.aws'));
    writeFileSync(join(this.home, '.aws/config'), CONFIG);
    writeFileSync(join(this.home, 'v.json'), '{"id":{"S":"from-file"}}');
    writeFileSync(join(this.home, 'bin.dat'), new Uint8Array([0, 255, 254, 65]));
    writeFileSync(join(this.home, 'list.txt'), 'one\r\ntwo\n');
  }

  /** 1 件を動かす。`execute` は、渡した環境だけを使って終わりまで進める */
  async run(
    item: Case,
    execute: (args: string[], env: Record<string, string>) => Promise<Omit<Result, 'requests' | 'saved'>>,
  ): Promise<Result> {
    const id = `run${String(this.sessions.size).padStart(4, '0')}`;
    const session = { seen: [] as Seen[], replies: item.replies ?? [] };
    this.sessions.set(id, session);
    const env: Record<string, string> = {
      HOME: this.home,
      PATH: '/usr/bin:/bin',
      TZ: TIME_ZONE,
      AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_ENDPOINT_URL: `http://127.0.0.1:${this.server.port}/${id}`,
      ...item.env,
    };
    for (const [key, value] of Object.entries(env)) if (value === '') delete env[key];
    const { code, out, err } = await execute(item.args, env);
    const clean = (text: string) =>
      text.replaceAll(id, 'ID').replaceAll(`:${this.server.port}`, ':PORT').replaceAll(this.home, 'HOME');
    const result: Result = { code, out: clean(out), err: clean(err), requests: session.seen };
    if (item.saves === undefined) return result;
    const path = join(this.home, item.saves);
    return { ...result, saved: existsSync(path) ? readable(readFileSync(path)) : null };
  }

  stop(): void {
    this.server.stop(true);
    rmSync(this.home, { recursive: true });
  }

  private async answer(request: Request): Promise<Response> {
    // `?` だけが付いた場合も見分けるため、分解せずに使う
    const [, id, path] = /^\w+:\/\/[^/]+\/(\w+)(.*)$/.exec(request.url)!;
    const { seen, replies } = this.sessions.get(id!)!;
    const headers = Object.fromEntries(request.headers);
    for (const name of VOLATILE) delete headers[name];
    if (headers.authorization) {
      headers.authorization = headers.authorization
        .replace(/\/\d{8}\//, '/DATE/')
        .replace(/Signature=\w+/, 'Signature=S');
    }
    if (headers['amz-sdk-request']) headers['amz-sdk-request'] = headers['amz-sdk-request'].replace(/ttl=\w+/, 'ttl=T');
    // 上流が自動で入れる冪等性トークンは、実行のたびに変わる
    const body = readable(new Uint8Array(await request.arrayBuffer())).replace(
      /[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g,
      'UUID',
    );
    seen.push({ method: request.method, path: path!, headers, body });
    const reply = replies[Math.min(seen.length, replies.length) - 1] ?? {};
    const raw = typeof reply.body === 'string' || reply.body instanceof Uint8Array;
    return new Response(raw ? (reply.body as string | Uint8Array<ArrayBuffer>) : JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/x-amz-json-1.1', ...reply.headers },
    });
  }
}
