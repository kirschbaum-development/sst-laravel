/**
 * Reads `.env` files the way Laravel Go reads them: with godotenv 1.5.1
 * (`godotenv.Read`), which differs from phpdotenv (`./dotenv`) and from
 * dotenvy (`./dotenvy`, Laravel Rust). A port of godotenv's `parser.go`:
 *
 * - The last value of a variable wins.
 * - `$NAME` and `${NAME}` (upper-case names) are replaced in unquoted and
 *   double-quoted values with the value an earlier line of the file gave
 *   the variable, or else nothing. The process's variables aren't used.
 *   `\$` keeps a `$`.
 * - Single-quoted values are kept as written.
 * - In double quotes, `\n` and `\r` are line breaks, and `\` before any
 *   other character keeps that character.
 * - `#` starts a comment only after whitespace; the last ` #` of an
 *   unquoted line does.
 *
 * Laravel Go then sets the process's variables over the file's.
 *
 * Used inside the `EnvFile` dynamic provider, so it must stay free of
 * imports.
 *
 * Ported from godotenv 1.5.1 (https://github.com/joho/godotenv), under its
 * MIT License:
 *
 * Copyright (c) 2013 John Barton
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

/**
 * godotenv's `isSpace`: whitespace, but not a line break. A regular
 * expression, not a `Set`: Pulumi serializes the dynamic provider with what
 * it captures, and a `Set` doesn't survive that.
 */
const SPACE = /^[\t\v\f\r \u0085\u00A0]$/;
const isSpace = (char: string) => SPACE.test(char);

/** Go's `unicode.IsSpace`. */
const isUnicodeSpace = (char: string) => /^[\t\n\v\f\r \u0085\u00A0\p{Z}]$/u.test(char);

const isKeyChar = (char: string) => /^[\p{L}\p{N}.]$/u.test(char);

function trimStartWith(value: string, test: (char: string) => boolean): string {
  const chars = [...value];
  let start = 0;
  while (start < chars.length && test(chars[start])) start++;
  return chars.slice(start).join('');
}

function trimEndWith(value: string, test: (char: string) => boolean): string {
  const chars = [...value];
  let end = chars.length;
  while (end > 0 && test(chars[end - 1])) end--;
  return chars.slice(0, end).join('');
}

const ESCAPE = /\\[^\n]/gu;
const UNESCAPE_CHARS = /\\([^$])/gu;
const EXPAND_VARIABLE = /(\\)?(\$)(\()?\{?([A-Z0-9_]+)?\}?/g;

function expandEscapes(value: string): string {
  const out = value.replace(ESCAPE, (match) => {
    const char = match.slice(1);

    return char === 'n' ? '\n' : char === 'r' ? '\r' : match;
  });

  return out.replace(UNESCAPE_CHARS, '$1');
}

function expandVariables(value: string, vars: Record<string, string>): string {
  return value.replace(EXPAND_VARIABLE, (match, escaped: string | undefined, _dollar: string, _paren: string | undefined, name: string | undefined) => {
    if (escaped === '\\') {
      return match.slice(1);
    }

    if (name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : '';
    }

    return match;
  });
}

/** Where the next statement starts: after whitespace and comment lines. */
function statementStart(src: string): string | undefined {
  for (;;) {
    const chars = [...src];
    const position = chars.findIndex((char) => !isUnicodeSpace(char));

    if (position === -1) {
      return undefined;
    }

    src = chars.slice(position).join('');

    if (src[0] !== '#') {
      return src;
    }

    const lineEnd = src.indexOf('\n');

    if (lineEnd === -1) {
      return undefined;
    }

    src = src.slice(lineEnd);
  }
}

function locateKeyName(src: string): [string, string] {
  src = trimStartWith(src, isSpace);

  if (src.startsWith('export')) {
    const trimmed = src.slice('export'.length);

    if (trimmed.length > 0 && isSpace([...trimmed][0])) {
      src = trimStartWith(trimmed, isSpace);
    }
  }

  let key = '';
  let offset = 0;
  const chars = [...src];
  let index = 0;

  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];

    if (isSpace(char)) {
      index += char.length;
      continue;
    }

    if (char === '=' || char === ':') {
      key = src.slice(0, index);
      offset = index + 1;
      break;
    }

    if (char !== '_' && !isKeyChar(char)) {
      throw new Error(`unexpected character ${JSON.stringify(char)} in variable name near ${JSON.stringify(src)}`);
    }

    // godotenv reads the name a byte at a time, each byte as the Latin-1
    // character of its value: a character beyond ASCII passes only when
    // each of its UTF-8 bytes is a letter, a digit, or a space there.
    if (char.codePointAt(0)! > 0x7f) {
      for (const byte of new TextEncoder().encode(char)) {
        const latin1 = String.fromCharCode(byte);

        if (!isSpace(latin1) && !isKeyChar(latin1)) {
          throw new Error(`unexpected character ${JSON.stringify(latin1)} in variable name near ${JSON.stringify(src)}`);
        }
      }
    }

    index += char.length;
  }

  if (src.length === 0) {
    throw new Error('zero length string');
  }

  return [trimEndWith(key, isUnicodeSpace), trimStartWith(src.slice(offset), isSpace)];
}

function extractValue(src: string, vars: Record<string, string>): [string, string | undefined] {
  const quote = src[0] === '"' || src[0] === "'" ? src[0] : undefined;

  if (!quote) {
    let lineEnd = src.search(/[\n\r]/);

    if (lineEnd === -1) {
      lineEnd = src.length;

      if (lineEnd === 0) {
        return ['', undefined];
      }
    }

    const line = [...src.slice(0, lineEnd)];
    let end = line.length;

    if (end === 0) {
      return ['', src.slice(lineEnd)];
    }

    for (let i = end - 1; i >= 0; i--) {
      if (line[i] === '#' && i > 0 && isSpace(line[i - 1])) {
        end = i;
        break;
      }
    }

    const trimmed = trimEndWith(trimStartWith(line.slice(0, end).join(''), isSpace), isSpace);

    return [expandVariables(trimmed, vars), src.slice(lineEnd)];
  }

  for (let i = 1; i < src.length; i++) {
    if (src[i] !== quote || src[i - 1] === '\\') {
      continue;
    }

    const isQuote = (char: string) => char === quote;
    let value = trimStartWith(trimEndWith(src.slice(0, i), isQuote), isQuote);

    if (quote === '"') {
      value = expandVariables(expandEscapes(value), vars);
    }

    return [value, src.slice(i + 1)];
  }

  const lineEnd = src.indexOf('\n');

  throw new Error(`unterminated quoted value ${src.slice(0, lineEnd === -1 ? src.length : lineEnd)}`);
}

/**
 * The variables of an env file, as `godotenv.Read` reads them. Throws an
 * error with godotenv's message when it can't read the file, which Laravel
 * Go then refuses to start with.
 */
export function parseGodotenvFile(content: string): Record<string, string> {
  // Without a prototype, so any variable name is kept, `__proto__` included.
  const out: Record<string, string> = Object.create(null);
  let src: string | undefined = content.replace(/\r\n/g, '\n');

  for (;;) {
    src = statementStart(src);

    if (src === undefined) {
      break;
    }

    const [key, rest] = locateKeyName(src);
    const [value, left] = extractValue(rest, out);

    out[key] = value;

    if (left === undefined) {
      break;
    }

    src = left;
  }

  return out;
}

/**
 * The variables of an env file for a Laravel Go app's containers, as
 * `loadDotenvyFile` and `loadEnvFile` give them for the other runtimes.
 * godotenv fills in `${VAR}` from the file only, so unlike them, the
 * process's variables (`_environment`) change nothing here: Laravel Go sets
 * them over the file's, as ECS does with the containers' own.
 */
export function loadGodotenvFile(content: string, _environment: Record<string, string> = {}): Record<string, string> {
  return parseGodotenvFile(content);
}

const UNQUOTED = /^[A-Za-z0-9_.,:/@%+=-]*$/;
const EDGE_SPACE = /^[\t\v\f ]|[\t\v\f ]$/;

/**
 * The value as godotenv reads it back exactly, or `undefined` when it
 * can't: godotenv strips every quote at the ends of a quoted value, and a
 * `\` before the closing quote escapes it. So, in order:
 *
 * - as it is, when it has only safe characters;
 * - in single quotes, kept as written, without `'`, `\r`, or a final `\`;
 * - in double quotes, with `\ " $` escaped and line breaks as `\n` and
 *   `\r`, unless it ends with `"` or `\`;
 * - unquoted, with `$` escaped, when it's on one line, doesn't start with a
 *   quote, has no space at either end, no ` #`, and no U+0085 or U+00A0
 *   (spaces to godotenv, which the containers' awk can't tell apart).
 *
 * `GO_ENVIRONMENT_SCRIPT` (`./build-files`) does the same in the containers.
 */
export function toGodotenvValue(value: string): string | undefined {
  if (UNQUOTED.test(value)) {
    return value;
  }

  if (!value.includes("'") && !value.includes('\r') && !value.endsWith('\\')) {
    return `'${value}'`;
  }

  if (!value.endsWith('"') && !value.endsWith('\\')) {
    return `"${value.replace(/[\\"$]/g, (char) => `\\${char}`).replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
  }

  if (!/[\n\r\u0085\u00A0]/.test(value) && !/^["']/.test(value) && !EDGE_SPACE.test(value) && !/[\t\v\f ]#/.test(value)) {
    return value.replace(/\$/g, '\\$');
  }

  return undefined;
}

/**
 * An env file Laravel Go reads back exactly, sorted by name. A value
 * godotenv can't read back (`toGodotenvValue`) is left out, with a comment
 * that says so: the containers get every value from ECS, which Laravel Go
 * sets over the file's.
 */
export function toGodotenvFileContent(vars: Record<string, string>): string {
  return Object.keys(vars)
    .sort()
    .map((key) => {
      const value = toGodotenvValue(vars[key]);

      return value === undefined
        ? `# ${key} is left out: Laravel Go can't read its value back from a .env file.`
        : `${key}=${value}`;
    })
    .join('\n');
}
