/**
 * Removes NUL characters from every string (and object key) in a JSON-bound value. Postgres refuses `\u0000` in jsonb
 * ("unsupported Unicode escape sequence", 22P05) and in text, so one message carrying it used to fail its insert: a
 * live message was lost, and a history batch fell back to row by row and dropped that row (see #60).
 *
 * Only plain objects and arrays are walked; anything else (Uint8Array, Buffer, class instances) is returned as is.
 * Copy on write: a value with no NUL anywhere is returned unchanged, so the common case allocates nothing.
 */
export function stripNul<T>(value: T): T {
  return strip(value) as T;
}

const NUL = /\u0000/g; // eslint-disable-line no-control-regex

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function strip(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.includes('\u0000') ? value.replace(NUL, '') : value;
  }

  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    value.forEach((item, i) => {
      const cleaned = strip(item);
      if (cleaned !== item) {
        copy ??= value.slice();
        copy[i] = cleaned;
      }
    });
    return copy ?? value;
  }

  if (isPlainObject(value)) {
    let copy: Record<string, unknown> | undefined;
    for (const key of Object.keys(value)) {
      const item = value[key];
      const cleaned = strip(item);
      const cleanKey = key.includes('\u0000') ? key.replace(NUL, '') : key;
      if (cleaned !== item || cleanKey !== key) {
        if (!copy) {
          copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
          for (const k of Object.keys(value)) copy[k] = value[k];
        }
        if (cleanKey !== key) delete copy[key];
        copy[cleanKey] = cleaned;
      }
    }
    return copy ?? value;
  }

  return value;
}
