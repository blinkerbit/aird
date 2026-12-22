// canon(x): the canonical JSON everything signed or hashed goes through
// (format §0). Keys sorted by UTF-16 code unit, no whitespace, integers only,
// fields set to undefined left out. It matches Python's
// json.dumps(x, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
// for the values Aird signs (ASCII keys), which the server (aird/next/keys)
// uses to check the same bytes.
import { FormatError, utf8 } from './bytes';

function encode(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) throw new FormatError(`canon: ${path} is not a safe integer`);
      return Object.is(value, -0) ? '0' : String(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item: unknown, index) => {
          if (item === undefined) throw new FormatError(`canon: ${path}[${index}] is undefined`);
          return encode(item, `${path}[${index}]`);
        }).join(',')}]`;
      }
      if (ArrayBuffer.isView(value)) throw new FormatError(`canon: ${path} is bytes (encode it as b64u first)`);
      const record = value as Record<string, unknown>;
      // UTF-16 code unit order, as the format says (not localeCompare).
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort((a, b) => (a < b ? -1 : Number(a > b)));
      const members = keys.map((key) => JSON.stringify(key) + ':' + encode(record[key], path + '.' + key));
      return '{' + members.join(',') + '}';
    }
    default:
      throw new FormatError(`canon: ${path} has type ${typeof value}`);
  }
}

/** The canonical JSON text of a value. */
export function canon(value: unknown): string {
  return encode(value, '$');
}

/** canon() as UTF-8 bytes. */
export function canonBytes(value: unknown): Uint8Array<ArrayBuffer> {
  return utf8(canon(value));
}
