/** Python 3.14 の argparse のうち、aws が使う部分 */
import { paramValidation } from './errors.ts';
import { closeMatches, stringRepr, ValueError, type Value } from './python.ts';

export interface Action {
  /** `--name`。位置引数なら null */
  flag: string | null;
  dest: string;
  /** null はちょうど 1 個、0 は値を取らない */
  nargs: null | 0 | '?' | '*' | '+';
  required: boolean;
  fallback?: Value;
  /** 値を取らない引数が書き込む値、または `?` で値が省かれたときの値 */
  constant?: Value;
  choices?: string[];
  /** エラー文に出る型の名前と、変換 */
  type?: { name: string; convert: (text: string) => Value };
  /** 現れたらすぐに呼ぶ。残りの引数に誤りがあっても先に動く */
  onSeen?: () => never;
}

class ArgumentError extends Error {
  constructor(action: Action | null, message: string) {
    super(action ? `argument ${action.flag ?? action.dest}: ${message}` : message);
  }
}

type Candidate = [action: Action | null, flag: string, separator: string | null, explicit: string | null];

const PATTERNS: Record<string, [option: string, positional: string]> = {
  null: ['(A)', '(-*A-*)'],
  '0': ['()', '(-*-*)'],
  '?': ['(A?)', '(-*A?-*)'],
  '*': ['(A*)', '(-*[A-]*)'],
  '+': ['(A+)', '(-*A[A-]*)'],
};
/** 上流は、全ての段階で同じ使い方を出す */
export const USAGE = `aws [options] <command> <subcommand> [<subcommand> ...] [parameters]
To see help text, you can run:

  aws help
  aws <command> help
  aws <command> <subcommand> help
`;

const pattern = (action: Action) => PATTERNS[String(action.nargs)]![action.flag === null ? 1 : 0];

export interface Parsed {
  values: Map<string, Value>;
  rest: string[];
}

export class ArgumentParser {
  private readonly options = new Map<string, Action>();
  private readonly positionals: Action[] = [];

  constructor(actions: Iterable<Action>) {
    for (const action of actions) {
      if (action.flag === null) this.positionals.push(action);
      else this.options.set(action.flag, action);
    }
  }

  parse(args: string[]): Parsed {
    try {
      return this.run(args);
    } catch (error) {
      if (error instanceof ArgumentError) throw paramValidation(`${error.message}\n\nusage: ${USAGE}`);
      throw error;
    }
  }

  private run(args: string[]): Parsed {
    const values = new Map<string, Value>();
    const actions = [...this.options.values(), ...this.positionals];
    for (const { dest, fallback } of actions) if (!values.has(dest)) values.set(dest, fallback ?? null);

    const found = new Map<number, Candidate[]>();
    let shape = '';
    for (const [at, arg] of args.entries()) {
      if (shape.includes('-')) shape += 'A';
      else if (arg === '--') shape += '-';
      else {
        const candidates = this.candidates(arg);
        if (candidates) found.set(at, candidates);
        shape += candidates ? 'O' : 'A';
      }
    }

    const seen = new Set<Action>();
    const rest: string[] = [];
    const take = (action: Action, strings: string[]) => {
      seen.add(action);
      action.onSeen?.();
      values.set(action.dest, this.read(action, strings));
    };

    let waiting = this.positionals;
    const positional = (start: number): number => {
      const counts = matchPartial(waiting, shape.slice(start));
      for (const [index, count] of counts.entries()) {
        const strings = args.slice(start, start + count);
        if (shape.slice(start, start + count).includes('-')) strings.splice(strings.indexOf('--'), 1);
        start += count;
        take(waiting[index]!, strings);
      }
      waiting = waiting.slice(counts.length);
      return start;
    };

    const optional = (start: number): number => {
      const candidates = found.get(start)!;
      if (candidates.length > 1) {
        throw new ArgumentError(
          null,
          `ambiguous option: ${args[start]} could match ${candidates.map(([, flag]) => flag).join(', ')}`,
        );
      }
      const [action, , , explicit] = candidates[0]!;
      if (!action) {
        rest.push(args[start]!);
        return start + 1;
      }
      if (explicit !== null) {
        if (matchCount(action, 'A') !== 1)
          throw new ArgumentError(action, `ignored explicit argument ${stringRepr(explicit)}`);
        take(action, [explicit]);
        return start + 1;
      }
      const stop = start + 1 + matchCount(action, shape.slice(start + 1));
      take(action, args.slice(start + 1, stop));
      return stop;
    };

    const last = Math.max(-1, ...found.keys());
    let at = 0;
    while (at <= last) {
      let next = at;
      while (!found.has(next)) next++;
      if (next !== at) {
        const end = positional(at);
        if (end > at) {
          at = end;
          continue;
        }
      }
      if (!found.has(at)) {
        rest.push(...args.slice(at, next));
        at = next;
      }
      at = optional(at);
    }
    rest.push(...args.slice(positional(at)));

    const missing = actions
      .filter((action) => action.required && !seen.has(action))
      .map((action) => action.flag ?? action.dest);
    if (missing.length > 0)
      throw new ArgumentError(null, `the following arguments are required: ${missing.join(', ')}`);
    return { values, rest };
  }

  /** `-` で始まる文字列が、どの引数に当たるか。値として扱うなら null */
  private candidates(arg: string): Candidate[] | null {
    if (!arg.startsWith('-')) return null;
    const exact = this.options.get(arg);
    if (exact) return [[exact, arg, null, null]];
    if (arg.length === 1) return null;
    const at = arg.indexOf('=');
    const name = at < 0 ? arg : arg.slice(0, at);
    const separator = at < 0 ? null : '=';
    const explicit = at < 0 ? null : arg.slice(at + 1);
    const direct = this.options.get(name);
    if (direct && separator) return [[direct, name, separator, explicit]];
    if (arg.startsWith('--')) {
      const matches = [...this.options].filter(([flag]) => flag.startsWith(name));
      if (matches.length > 0) return matches.map(([flag, action]) => [action, flag, separator, explicit]);
    }
    if (/^-\.?\d/.test(arg) || arg.includes(' ')) return null;
    return [[null, arg, null, null]];
  }

  private read(action: Action, strings: string[]): Value {
    if (action.nargs === 0) return action.constant ?? null;
    if (strings.length === 0 && action.nargs === '?')
      return (action.flag === null ? action.fallback : action.constant) ?? null;
    const values = strings.map((text) => {
      const value = convert(action, text);
      if (action.choices && !action.choices.includes(text)) {
        const possible = closeMatches(text, action.choices, 3, 0.8).map((word) => `  * ${word}`);
        const hint = possible.length > 0 ? ['Maybe you meant:\n', ...possible] : [];
        throw new ArgumentError(action, [`Found invalid choice '${text}'\n`, ...hint].join('\n'));
      }
      return value;
    });
    return action.nargs === null || action.nargs === '?' ? values[0]! : values;
  }
}

function convert(action: Action, text: string): Value {
  if (!action.type) return text;
  try {
    return action.type.convert(text);
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw new ArgumentError(action, `invalid ${action.type.name} value: ${stringRepr(text)}`);
  }
}

function matchCount(action: Action, shape: string): number {
  const match = new RegExp(`^${pattern(action)}`).exec(shape);
  if (match) return match[1]!.length;
  throw new ArgumentError(action, action.nargs === '+' ? 'expected at least one argument' : 'expected one argument');
}

function matchPartial(actions: Action[], shape: string): number[] {
  for (let count = actions.length; count > 0; count--) {
    const match = new RegExp(`^${actions.slice(0, count).map(pattern).join('')}`).exec(shape);
    if (!match) continue;
    const lengths = match.slice(1).map((group) => group.length);
    // 後ろに別の引数が続くなら、空の一致は後回しにする
    if (shape[match[0].length] === 'O') while (lengths.at(-1) === 0) lengths.pop();
    return lengths;
  }
  return [];
}
