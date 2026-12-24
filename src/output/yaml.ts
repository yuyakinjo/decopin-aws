/** libyaml の出力 (ruamel.yaml の safe、折り返し 80 桁、ブロック形式)。文書は 1 つだけ出す */
import { compareStrings, floatRepr, isDict, str, type Value } from '../python.ts';

const WIDTH = 80;

/** 引用符なしで書くと文字列以外に読める値 (ruamel の YAML 1.2 の規則) */
const IMPLICIT: [first: RegExp, pattern: RegExp][] = [
  [/^[tTfF]/, /^(?:true|True|TRUE|false|False|FALSE)$/],
  [
    /^[-+0-9.]/,
    /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+]?[0-9]+)?|[-+]?[0-9][0-9_]*[eE][-+]?[0-9]+|[-+]?\.[0-9_]+(?:[eE][-+][0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/,
  ],
  [/^[-+0-9]/, /^(?:[-+]?0b[01_]+|[-+]?0o?[0-7_]+|[-+]?[0-9_]+|[-+]?0x[0-9a-fA-F_]+)$/],
  [/^/, /^(?:<<|=|~|null|Null|NULL|)$/],
  [
    /^[0-9]/,
    /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9][0-9]?-[0-9][0-9]?(?:[Tt]|[ \t]+)[0-9][0-9]?:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9][0-9]?(?::[0-9]{2})?))?)$/,
  ],
  [/^/, /^[!&*]$/],
];
const readsAsString = (text: string) => !IMPLICIT.some(([first, pattern]) => first.test(text) && pattern.test(text));

const isBreak = (char: string | undefined) => char !== undefined && '\r\n\x85\u2028\u2029'.includes(char);
const isBlank = (char: string | undefined) =>
  char === undefined || char === ' ' || char === '\t' || char === '\0' || isBreak(char);

/** libyaml が印字できるとみなす文字。基本多言語面の外は含まない */
function isPrintable(char: string): boolean {
  const code = char.codePointAt(0)!;
  return (
    code === 0x0a ||
    (code >= 0x20 && code <= 0x7e) ||
    (code >= 0xa0 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd && code !== 0xfeff)
  );
}

interface Analysis {
  multiline: boolean;
  plain: boolean;
  single: boolean;
}

function analyze(chars: string[]): Analysis {
  if (chars.length === 0) return { multiline: false, plain: true, single: true };
  let indicators = /^(?:---|\.\.\.)$/.test(chars.slice(0, 3).join(''));
  let breaks = false;
  let special = false;
  let breakThenSpace = false;
  let spaceThenBreak = false;
  for (const [at, char] of chars.entries()) {
    const followed = isBlank(chars[at + 1]);
    if (at === 0 && ('#,[]{}&*!|>\'"%@`'.includes(char) || ('?:-'.includes(char) && followed))) indicators = true;
    if (at > 0 && ((char === ':' && followed) || (char === '#' && isBlank(chars[at - 1])))) indicators = true;
    if (!isPrintable(char)) special = true;
    if (isBreak(char)) {
      breaks = true;
      if (chars[at - 1] === ' ') spaceThenBreak = true;
    }
    if (char === ' ' && isBreak(chars[at - 1])) breakThenSpace = true;
  }
  const edge = [chars[0], chars.at(-1)].some((char) => char === ' ' || isBreak(char));
  const escaped = spaceThenBreak || special;
  return {
    multiline: breaks,
    plain: !(indicators || breaks || edge || breakThenSpace || escaped),
    single: !(breakThenSpace || escaped),
  };
}

const ESCAPES: Record<string, string> = {
  '\0': '0',
  '\x07': 'a',
  '\b': 'b',
  '\t': 't',
  '\n': 'n',
  '\v': 'v',
  '\f': 'f',
  '\r': 'r',
  '\x1b': 'e',
  '"': '"',
  '\\': '\\',
  '\x85': 'N',
  '\xa0': '_',
  '\u2028': 'L',
  '\u2029': 'P',
};

class Emitter {
  out = '';
  private column = 0;
  private indent = -1;
  private whitespace = true;
  private indention = true;
  /** 2 回以上現れる値には名前を付け、2 回目からは名前で参照する */
  private readonly anchors = new Map<Value, string | null>();
  private readonly written = new Set<Value>();
  private anchorCount = 0;

  document(value: Value): string {
    this.findShared(value);
    this.node(value, false, false);
    if (this.column > 0) this.breakLine();
    return this.out;
  }

  private findShared(value: Value): void {
    if (!Array.isArray(value) && !isDict(value)) return;
    if (this.anchors.has(value)) {
      if (this.anchors.get(value) === null) this.anchors.set(value, `id${String(++this.anchorCount).padStart(3, '0')}`);
      return;
    }
    this.anchors.set(value, null);
    for (const item of Array.isArray(value) ? value : sorted(value).map(([, item]) => item)) this.findShared(item);
  }

  private node(value: Value, inMapping: boolean, key: boolean): void {
    if (!Array.isArray(value) && !isDict(value)) {
      this.scalar(value, key);
      return;
    }
    const anchor = this.anchors.get(value);
    if (anchor) {
      this.indicator(`${this.written.has(value) ? '*' : '&'}${anchor}`, true);
      if (this.written.has(value)) return;
      this.written.add(value);
    }
    if (Array.isArray(value)) this.sequence(value, inMapping);
    else this.mapping(value);
  }

  private sequence(items: Value[], inMapping: boolean): void {
    if (items.length === 0) return this.empty('[', ']');
    const saved = this.indent;
    // `キー:` の下のリストは字下げしない
    if (!(inMapping && !this.indention)) this.indent = saved < 0 ? 0 : saved + 2;
    else if (saved < 0) this.indent = 0;
    for (const item of items) {
      this.newLine();
      this.indicator('-', true, false, true);
      this.node(item, false, false);
    }
    this.indent = saved;
  }

  private mapping(dict: Map<string, Value>): void {
    if (dict.size === 0) return this.empty('{', '}');
    const saved = this.indent;
    this.indent = saved < 0 ? 0 : saved + 2;
    for (const [key, value] of sorted(dict)) {
      this.newLine();
      const simple = Buffer.byteLength(key) <= 128 && !analyze([...key]).multiline;
      if (!simple) this.indicator('?', true, false, true);
      this.node(key, true, simple);
      if (simple) this.indicator(':', false);
      else {
        this.newLine();
        this.indicator(':', true, false, true);
      }
      this.node(value, true, false);
    }
    this.indent = saved;
  }

  private empty(open: string, close: string): void {
    this.indicator(open, true, true);
    this.indicator(close, false);
  }

  private scalar(value: Value, key: boolean): void {
    const isText = typeof value === 'string';
    const text = isText ? value : plainText(value);
    const chars = [...text];
    const { multiline, plain, single } = analyze(chars);
    const saved = this.indent;
    this.indent = saved < 0 ? 2 : saved + 2;
    if (key && multiline) this.doubleQuoted(chars, key);
    else if (plain && !(chars.length === 0 && key) && (!isText || readsAsString(text))) this.plain(chars, key);
    else if (single) this.singleQuoted(chars, key);
    else this.doubleQuoted(chars, key);
    this.indent = saved;
  }

  private plain(chars: string[], key: boolean): void {
    if (!this.whitespace && chars.length > 0) this.put(' ');
    this.whitespace = false;
    for (const [at, char] of chars.entries()) {
      const fold = char === ' ' && !key && chars[at - 1] !== ' ' && this.column > WIDTH && chars[at + 1] !== ' ';
      if (fold) this.newLine();
      else this.put(char);
      if (char !== ' ') this.indention = false;
    }
    this.whitespace = false;
    this.indention = false;
  }

  private singleQuoted(chars: string[], key: boolean): void {
    this.indicator("'", true);
    let breaks = false;
    for (const [at, char] of chars.entries()) {
      if (char === ' ') {
        const inside = at !== 0 && at !== chars.length - 1;
        if (!key && chars[at - 1] !== ' ' && this.column > WIDTH && inside && chars[at + 1] !== ' ') this.newLine();
        else this.put(char);
        continue;
      }
      if (isBreak(char)) {
        if (!breaks && char === '\n') this.breakLine();
        this.writeBreak(char);
        this.indention = true;
        breaks = true;
        continue;
      }
      if (breaks) this.newLine();
      if (char === "'") this.put("'");
      this.put(char);
      this.indention = false;
      breaks = false;
    }
    if (breaks) this.newLine();
    this.indicator("'", false);
    this.whitespace = false;
    this.indention = false;
  }

  private doubleQuoted(chars: string[], key: boolean): void {
    this.indicator('"', true);
    let spaces = false;
    for (const [at, char] of chars.entries()) {
      if (!isPrintable(char) || isBreak(char) || char === '"' || char === '\\') {
        this.put('\\');
        const code = char.codePointAt(0)!;
        const [letter, digits] = code <= 0xff ? ['x', 2] : code <= 0xffff ? ['u', 4] : ['U', 8];
        for (const c of ESCAPES[char] ??
          `${letter}${code
            .toString(16)
            .toUpperCase()
            .padStart(digits as number, '0')}`)
          this.put(c);
        spaces = false;
      } else if (char === ' ') {
        if (!key && !spaces && this.column > WIDTH && at !== 0 && at !== chars.length - 1) {
          this.newLine();
          if (chars[at + 1] === ' ') this.put('\\');
        } else this.put(char);
        spaces = true;
      } else {
        this.put(char);
        spaces = false;
      }
    }
    this.indicator('"', false);
    this.whitespace = false;
    this.indention = false;
  }

  private indicator(text: string, needsSpace: boolean, whitespace = false, indention = false): void {
    if (needsSpace && !this.whitespace) this.put(' ');
    for (const char of text) this.put(char);
    this.whitespace = whitespace;
    this.indention &&= indention;
  }

  private newLine(): void {
    const indent = Math.max(this.indent, 0);
    if (!this.indention || this.column > indent || (this.column === indent && !this.whitespace)) this.breakLine();
    while (this.column < indent) this.put(' ');
    this.whitespace = true;
    this.indention = true;
  }

  private put(char: string): void {
    this.out += char;
    this.column++;
  }
  private breakLine(): void {
    this.writeBreak('\n');
  }
  private writeBreak(char: string): void {
    this.out += char;
    this.column = 0;
  }
}

const sorted = (dict: Map<string, Value>) => [...dict].sort(([a], [b]) => compareStrings(a, b));

function plainText(value: Value): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '.nan';
    if (!Number.isFinite(value)) return value > 0 ? '.inf' : '-.inf';
    return floatRepr(value).toLowerCase();
  }
  return typeof value === 'boolean' ? String(value) : str(value);
}

/** 辞書かリストを 1 つの文書にする */
export const dumpYaml = (value: Value): string => new Emitter().document(value);
