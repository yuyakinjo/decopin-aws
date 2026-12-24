/** `rest-json` 方式 */
import { CliError } from '../errors.ts';
import type { Shape } from '../model.ts';
import { isDict, parseFloatStrict, parseInteger, typeName, type Dict, type Value } from '../python.ts';
import { loadBody, parseJsonError, parseShape, serializeShape } from './json.ts';
import { encodeJson, type Protocol } from './protocol.ts';
import { parseRest, serializeRest, type RestBody } from './rest.ts';

const body: RestBody = {
  contentType: 'application/json',
  serialize: (params, shape) => encodeJson(serializeShape(params, shape)),
  empty: (shape) =>
    shape.model.payload !== undefined || [...shape.members.values()].some((member) => !member.model.location)
      ? encodeJson(new Map())
      : null,
  parse: loadBody,
  // 本文が空のリストは `{}` として届く
  parseShape: (shape, value, options) =>
    parseShape(shape, shape.type === 'list' && isDict(value) ? [...value.keys()] : value, options, scalar),
};

/** json 方式と違い、宣言された型にそろえる */
function scalar(shape: Shape, value: Value): Value {
  switch (shape.type) {
    case 'boolean':
      return typeof value === 'string' ? value.toLowerCase() === 'true' : value === true;
    case 'integer':
    case 'long':
      if (typeof value === 'bigint') return value;
      if (typeof value === 'boolean') return value ? 1n : 0n;
      if (typeof value === 'number') return BigInt(Math.trunc(value));
      if (typeof value === 'string') return parseInteger(value);
      throw new CliError(
        `int() argument must be a string, a bytes-like object or a real number, not '${typeName(value)}'`,
      );
    case 'float':
    case 'double':
      if (typeof value === 'string') return parseFloatStrict(value);
      if (typeof value === 'object') {
        throw new CliError(`float() argument must be a string or a real number, not '${typeName(value)}'`);
      }
      return Number(value);
    default:
      return value;
  }
}

export const restJsonProtocol: Protocol = {
  serialize: (params, operation) => serializeRest(params, operation, body),
  parse: (response, shape, options) => parseRest(response, shape, options, body),
  parseModeledError: (response, shape, options) => parseRest(response, shape, options, body),

  parseError(response) {
    const parsed = parseJsonError(response);
    const content = loadBody(response.body) as Dict;
    const header = response.headers.get('x-amzn-errortype');
    let code: Value = null;
    if (header !== undefined) code = header;
    else if (content.has('code')) code = content.get('code')!;
    else if (content.has('Code')) code = content.get('Code')!;
    if (typeof code === 'string') code = code.split(':', 1)[0]!.split('#').at(-1)!;
    if (code !== null) (parsed.get('Error') as Dict).set('Code', code);
    return parsed;
  },
};
