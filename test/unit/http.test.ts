/**
 * 途中で壊れる応答の扱い。HTTP のスタブでは作れないので、TCP で直接返す。
 * 期待値は、同じ応答を上流 (aws-cli 2.44.7 の Python) に返して得た結果。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { TCPSocketListener } from 'bun';
import { send } from '../../src/http.ts';

let server: TCPSocketListener | undefined;
afterEach(() => server?.stop(true));

async function read(answer: string, { streaming = true, close = true } = {}) {
  server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket) {
        socket.write(answer);
        if (close) socket.end();
      },
    },
  });
  const sizes: number[] = [];
  try {
    const { body, stream } = await send(
      { method: 'GET', url: `http://127.0.0.1:${server.port}/`, headers: new Map(), body: new Uint8Array() },
      { verify: true, connectTimeout: 5, readTimeout: close ? 5 : 0.2 },
      streaming,
    );
    for await (const chunk of stream ?? []) sizes.push(chunk.length);
    return { sizes, body: new TextDecoder().decode(body), error: null };
  } catch (error) {
    return { sizes, body: null, error: (error as Error).message.replaceAll(`${server.port}`, 'PORT') };
  }
}

const big = 'x'.repeat(40_000);
const CHUNKED = 'Transfer-Encoding: chunked\r\n\r\n';

describe('保存する応答', () => {
  test('長さが足りなければ、届いた分を渡してから失敗する', async () => {
    expect(await read(`HTTP/1.1 200 OK\r\nContent-Length: 50000\r\n\r\n${big}`)).toEqual({
      sizes: [32768, 7232],
      body: null,
      error: '40000 read, but total bytes expected is 50000.',
    });
  });

  test('chunked の途中で切れたら、32768 に満たない残りを捨てる', async () => {
    expect(await read(`HTTP/1.1 200 OK\r\n${CHUNKED}9c40\r\n${big}\r\n`)).toEqual({
      sizes: [32768],
      body: null,
      error: "('Connection broken: IncompleteRead(7232 bytes read)', IncompleteRead(7232 bytes read))",
    });
  });

  test('届かなくなったら、時間切れになる', async () => {
    expect(await read('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc', { close: false })).toEqual({
      sizes: [],
      body: null,
      error: 'Read timeout on endpoint URL: "None"',
    });
  });
});

describe('保存する操作の、エラーの応答', () => {
  test('長さが足りなくても、届いた分を読む', async () => {
    expect(await read('HTTP/1.1 400 X\r\nContent-Length: 10\r\n\r\nabc')).toEqual({
      sizes: [],
      body: 'abc',
      error: null,
    });
  });

  test('chunked の途中で切れたら失敗する', async () => {
    const { error } = await read(`HTTP/1.1 400 X\r\n${CHUNKED}3\r\nabc\r\n`);
    expect(error).toBe('Response ended prematurely');
  });

  test('届かなくなったら、時間切れになる', async () => {
    const { error } = await read('HTTP/1.1 400 X\r\nContent-Length: 10\r\n\r\nabc', { close: false });
    expect(error).toBe("AWSHTTPConnectionPool(host='127.0.0.1', port=PORT): Read timed out.");
  });
});

test('保存しない応答は、途中で切れたら接続の失敗になる', async () => {
  const { error } = await read('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc', { streaming: false });
  expect(error).toBe(
    'Connection was closed before we received a valid response from endpoint URL: "http://127.0.0.1:PORT/".',
  );
});
