/** 出力先。端末ならページャーを通す */
import type { Environment } from '../config.ts';
import { CliError, EXIT } from '../errors.ts';
import { shellSplit } from '../python.ts';
import type { Sink } from './format.ts';

/** プロセスの外とのやり取り。テストでは差し替える */
export interface Io {
  env: Environment;
  stdout: Sink;
  stderr: Sink;
  /** 標準出力が端末か */
  tty: boolean;
  columns: number;
}

interface Writer {
  write(text: string): unknown;
  flush(): unknown;
}

/** 読む側が先に閉じても、失敗にはしない */
export function fileSink(open: () => Writer): Sink {
  let writer: Writer | undefined;
  let pending = '';
  return {
    write(text) {
      pending += text;
    },
    async flush() {
      if (pending === '') return;
      const text = pending;
      pending = '';
      try {
        writer ??= open();
        await writer.write(text);
        await writer.flush();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') throw error;
      }
    },
  };
}

/** 最初に書いたときに起動する */
export class Pager implements Sink {
  private child: Bun.Subprocess<'pipe', 'inherit', 'inherit'> | undefined;
  private sink: Sink | undefined;

  constructor(
    private readonly command: string,
    private readonly env: Environment,
  ) {}

  write(text: string): void {
    if (!this.sink) this.start();
    this.sink!.write(text);
  }

  async flush(): Promise<void> {
    await this.sink?.flush();
  }

  async close(): Promise<void> {
    if (!this.child) return;
    await this.flush();
    try {
      await this.child.stdin.end();
    } catch {
      // 先に閉じられている
    }
    await this.child.exited;
  }

  private start(): void {
    const words = shellSplit(this.command);
    if (Bun.which(words[0]!, { PATH: this.env.PATH ?? '' }) === null) {
      throw new CliError(
        `Unable to redirect output to pager. Received the following error when opening pager:\n[Errno 2] No such file or directory: '${words[0]}'\n\n` +
          'Learn more about configuring the output pager by running "aws help config-vars".',
        EXIT.configuration,
        'Pager',
      );
    }
    const child = Bun.spawn(words, {
      stdin: 'pipe',
      stdout: 'inherit',
      stderr: 'inherit',
      env: { LESS: 'FRX', ...this.env },
    });
    this.child = child;
    this.sink = fileSink(() => child.stdin);
  }
}
