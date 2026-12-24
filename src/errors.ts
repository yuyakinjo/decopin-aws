/** 終了コードと文面が決まっている失敗 */
import type { Dict } from './python.ts';

export const EXIT = { ok: 0, usage: 252, configuration: 253, client: 254, general: 255, interrupted: 130 } as const;

/**
 * 利用者に見せる失敗。
 * code は、終了コードと、enhanced 形式で前に付く `An error occurred (Code): ` を決める。
 */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exit: number = EXIT.general,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

export const paramValidation = (message: string) => new CliError(message, EXIT.usage, 'ParamValidation');
export const configurationError = (message: string) => new CliError(message, EXIT.configuration, 'Configuration');

/** API が返したエラー */
export class ClientError extends Error {
  constructor(
    /** `Error` と、エラーの型に宣言されたフィールド */
    readonly response: Dict,
    readonly operation: string,
    /** 表示してよい、モデルに宣言されたフィールド */
    readonly fields: Set<string>,
    retries: number | null,
  ) {
    const error = response.get('Error') as Dict;
    const text = (key: string) => {
      const value = error.get(key);
      return value === undefined ? 'Unknown' : value === null ? 'None' : String(value);
    };
    const reached = retries === null ? '' : ` (reached max retries: ${retries})`;
    super(`An error occurred (${text('Code')}) when calling the ${operation} operation${reached}: ${text('Message')}`);
  }
}

/** まだ実装していない機能。黙って違う動きをしないために使う */
export class Unsupported extends CliError {
  constructor(what: string) {
    super(`decopin-aws はまだ ${what} に対応していません`);
  }
}
