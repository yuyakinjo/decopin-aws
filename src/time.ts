/** datetime と dateutil のうち、API の時刻に使う範囲 */

const MICRO = 1_000_000n;

/** 時刻帯つきの datetime */
export class Instant {
  constructor(
    /** 1970-01-01T00:00:00Z からのマイクロ秒 */
    readonly micros: bigint,
    /** UTC との差 (分)。null は時刻帯なし */
    readonly offset: number | null,
  ) {}

  /** エポック秒。小数があるときだけ number にする (Python の int と float の区別) */
  epoch(): bigint | number {
    return this.micros % MICRO === 0n ? this.micros / MICRO : Number(this.micros) / 1e6;
  }

  isoformat(separator = 'T'): string {
    const { date, micro } = this.local();
    const fraction = micro === 0 ? '' : `.${String(micro).padStart(6, '0')}`;
    return `${date.slice(0, 10)}${separator}${date.slice(11, 19)}${fraction}${zone(this.offset)}`;
  }

  /** UTC の `%Y-%m-%dT%H:%M:%S[.%f]Z` */
  utcIso(): string {
    return new Instant(this.micros, null).isoformat().concat('Z');
  }

  private local(): { date: string; micro: number } {
    const shifted = this.micros + BigInt(this.offset ?? 0) * 60n * MICRO;
    const micro = ((shifted % MICRO) + MICRO) % MICRO;
    return { date: isoDate(Number((shifted - micro) / 1000n)), micro: Number(micro) };
  }
}

function isoDate(millis: number): string {
  const date = new Date(millis);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) {
    throw new TimestampError('year is out of range');
  }
  return date.toISOString();
}

function zone(offset: number | null): string {
  if (offset === null) return '';
  const size = Math.abs(offset);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${offset < 0 ? '-' : '+'}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
}

export class TimestampError extends Error {}

/** datetime.fromtimestamp は最近接偶数へ丸める */
export function fromEpoch(seconds: number | bigint): Instant {
  if (typeof seconds === 'number' && !Number.isFinite(seconds)) {
    throw new TimestampError(
      Number.isNaN(seconds) ? 'cannot convert float NaN to integer' : 'cannot convert float infinity to integer',
    );
  }
  let micros: bigint;
  if (typeof seconds === 'bigint') micros = seconds * MICRO;
  else {
    const whole = Math.trunc(seconds);
    const scaled = (seconds - whole) * 1e6;
    let rounded = Math.round(scaled);
    if (Math.abs(scaled - Math.trunc(scaled)) === 0.5) rounded = 2 * Math.round(scaled / 2);
    micros = BigInt(whole) * MICRO + BigInt(rounded);
  }
  return new Instant(micros, localOffset(Number(micros / 1000n)));
}

/** dateutil の tzlocal。標準時と夏時間の差は今年の値を過去にも使う */
function localOffset(millis: number): number {
  const pair = (year: number) => {
    const offsets = [0, 6].map((month) => -new Date(year, month, 1).getTimezoneOffset());
    return { standard: Math.min(...offsets), summer: Math.max(...offsets) };
  };
  const moment = new Date(millis);
  if (Number.isNaN(moment.getTime())) throw new TimestampError('year is out of range');
  const now = pair(new Date().getFullYear());
  return -moment.getTimezoneOffset() > pair(moment.getFullYear()).standard ? now.summer : now.standard;
}

const ISO =
  /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?(?:[T ]+(\d{1,2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d+))?)?)?)?\s*(Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)?$/i;
const COMPACT = /^(\d{4})(\d{2})(\d{2})T(\d{2})(?:(\d{2})(?:(\d{2})(?:[.,](\d+))?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const SLASH =
  /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)?$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WORDS =
  /^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?(?:(\d{1,2})[ -]([a-z]{3,9})[ -,]+|([a-z]{3,9})\.?\s+(\d{1,2}),?\s+)(\d{4})(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)?$/i;

/**
 * botocore の parse_timestamp。数に読めるものは全てエポック秒になる (`2024` や `20240101` も)。
 * dateutil が受け付ける自由な書き方のうち、ISO 8601、`月/日/年`、RFC 822 と月名入りだけに対応する。
 */
export function parseTimestamp(value: string | number | bigint): Instant {
  if (typeof value !== 'string') return fromEpoch(value);
  const text = value.trim();
  if (/^[+-]?(\d+(_\d+)*\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
    const plain = text.replace(/_/g, '');
    return fromEpoch(/^[+-]?\d+$/.test(plain) ? BigInt(plain.replace(/^\+/, '')) : Number(plain));
  }
  const today = new Date();
  let parts: (string | undefined)[] | null = null;
  let match = ISO.exec(text) ?? COMPACT.exec(text);
  if (match) parts = match.slice(1);
  else if ((match = SLASH.exec(text))) parts = [match[3], match[1], match[2], ...match.slice(4)];
  else if ((match = WORDS.exec(text))) {
    const month = MONTHS.indexOf((match[2] ?? match[3])!.slice(0, 3).toLowerCase()) + 1;
    if (month > 0) parts = [match[5], String(month), match[1] ?? match[4], ...match.slice(6)];
  }
  if (!parts) throw new TimestampError(`Invalid timestamp "${value}": Unknown string format: ${value}`);
  const [year, month, day, hour, minute, second, fraction, zoneText] = parts;
  // 省いた日は今日の日になる (dateutil の既定)
  const fields = [year, month, day ?? today.getDate(), hour ?? 0, minute ?? 0, second ?? 0].map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const millis = Date.UTC(fields[0], fields[1] - 1, ...(fields.slice(2) as [number, number, number, number]));
  const check = new Date(millis);
  if (
    check.getUTCMonth() !== fields[1] - 1 ||
    check.getUTCDate() !== fields[2] ||
    fields[3] > 23 ||
    fields[4] > 59 ||
    fields[5] > 59
  ) {
    throw new TimestampError(`Invalid timestamp "${value}": out of range: ${value}`);
  }
  const micro = BigInt((fraction ?? '').slice(0, 6).padEnd(6, '0'));
  let offset: number | null = null;
  if (zoneText) {
    const signed = /^([+-])(\d{2}):?(\d{2})?$/.exec(zoneText);
    offset = signed ? (signed[1] === '-' ? -1 : 1) * (Number(signed[2]) * 60 + Number(signed[3] ?? 0)) : 0;
  }
  return new Instant(BigInt(millis) * 1000n + micro - BigInt(offset ?? 0) * 60n * MICRO, offset);
}

/** parse_to_aware_datetime。時刻帯の無い時刻は UTC とみなす */
export function toUtc(value: string | number | bigint | Instant): Instant {
  const instant = value instanceof Instant ? value : parseTimestamp(value);
  return new Instant(instant.micros, 0);
}
