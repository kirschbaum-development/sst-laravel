/**
 * Reads `.env` files the way Laravel Rust reads them: with dotenvy 0.15.7,
 * which differs from phpdotenv (`./dotenv`). A port of dotenvy's `iter.rs`
 * (how lines are joined) and `parse.rs` (how a line is read):
 *
 * - The first value of a variable wins: Laravel Rust sets a variable from
 *   the file only when it isn't set yet.
 * - `$NAME` and `${NAME}` are replaced in unquoted and double-quoted values,
 *   with the process's variable, or else the value an earlier line gave it
 *   (the last one, even when an earlier one wins), or else nothing.
 * - `#` starts a comment only after whitespace, so `a#b` stays `a#b`.
 * - Outside single quotes, `\` escapes `\ ' " $` and a space, and `\n` is a
 *   new line. Any other escape is an error, as is an unquoted space before
 *   more text.
 *
 * Used inside the `EnvFile` dynamic provider, so it must stay free of
 * imports.
 *
 * Ported from dotenvy 0.15.7 (https://github.com/allan2/dotenvy), under its
 * MIT License:
 *
 * Copyright (c) 2014 Santiago Lapresta and contributors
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

const WHITESPACE = /^\p{White_Space}$/u;
const ALPHANUMERIC = /^[\p{Alphabetic}\p{N}]$/u;

const isWhitespace = (char: string) => WHITESPACE.test(char);
const isAlphanumeric = (char: string) => ALPHANUMERIC.test(char);

/**
 * A line dotenvy can't read. Its message names the variable, never the
 * value. A plain `Error` with a name, not a subclass: the `EnvFile` provider,
 * which uses this file, is serialized for Pulumi's dynamic provider host.
 */
export const DOTENVY_PARSE_ERROR = 'DotenvyParseError';

function parseError(message: string): Error {
  const error = new Error(message);
  error.name = DOTENVY_PARSE_ERROR;
  return error;
}

type LineState =
  | 'complete'
  | 'escape'
  | 'strongOpen'
  | 'strongOpenEscape'
  | 'weakOpen'
  | 'weakOpenEscape'
  | 'comment'
  | 'whitespace';

/**
 * Splits the content into the logical lines dotenvy parses: a quoted value
 * may span lines, and a comment after whitespace is cut off.
 */
function logicalLines(content: string): string[] {
  const physical = content.split(/(?<=\n)/);
  const lines: string[] = [];
  let index = 0;

  while (index < physical.length) {
    let buffer = '';
    let state: LineState = 'complete';
    let done = false;

    while (!done) {
      if (index >= physical.length) {
        if (state !== 'complete') {
          throw parseError('a quoted value has no closing quote');
        }

        return lines;
      }

      const start = buffer.length;
      buffer += physical[index++];

      // dotenvy skips a line that starts with `#`, before reading it.
      if (buffer.trimStart().startsWith('#')) {
        lines.push('');
        done = true;
        continue;
      }

      const chars = [...buffer.slice(start)];
      let position = 0;

      for (const char of chars) {
        switch (state) {
          case 'whitespace':
            state = char === '#' ? 'comment' : char === '\\' ? 'escape' : char === '"' ? 'weakOpen' : char === "'" ? 'strongOpen' : 'complete';
            break;
          case 'escape':
            state = 'complete';
            break;
          case 'complete':
            state = isWhitespace(char) && char !== '\n' && char !== '\r'
              ? 'whitespace'
              : char === '\\' ? 'escape' : char === '"' ? 'weakOpen' : char === "'" ? 'strongOpen' : 'complete';
            break;
          case 'weakOpen':
            state = char === '\\' ? 'weakOpenEscape' : char === '"' ? 'complete' : 'weakOpen';
            break;
          case 'weakOpenEscape':
            state = 'weakOpen';
            break;
          case 'strongOpen':
            state = char === '\\' ? 'strongOpenEscape' : char === "'" ? 'complete' : 'strongOpen';
            break;
          case 'strongOpenEscape':
            state = 'strongOpen';
            break;
        }

        if (state === 'comment') {
          break;
        }

        position += char.length;
      }

      if (state === 'comment') {
        lines.push(buffer.slice(0, start + position));
        done = true;
      } else if (state === 'complete') {
        lines.push(buffer.replace(/\r?\n$/, ''));
        done = true;
      }
    }
  }

  return lines;
}

const trimStart = (value: string) => value.replace(/^\p{White_Space}+/u, '');
const trimEnd = (value: string) => value.replace(/\p{White_Space}+$/u, '');

type Substitutions = Map<string, string | undefined>;

function substitute(name: string, environment: Record<string, string>, substitutions: Substitutions): string {
  if (Object.prototype.hasOwnProperty.call(environment, name)) {
    return environment[name];
  }

  return substitutions.get(name) ?? '';
}

/** dotenvy's `parse_value`. */
function parseValue(input: string, environment: Record<string, string>, substitutions: Substitutions, key: string): string {
  let strongQuote = false;
  let weakQuote = false;
  let escaped = false;
  let expectingEnd = false;
  let output = '';
  let mode: 'none' | 'block' | 'escapedBlock' = 'none';
  let name = '';
  const fail = (problem: string): never => {
    throw parseError(`The value of ${key} ${problem}`);
  };

  for (const char of input) {
    if (expectingEnd) {
      if (char === ' ' || char === '\t') {
        continue;
      } else if (char === '#') {
        break;
      }

      fail('has whitespace without quotes');
    } else if (escaped) {
      if (char === '\\' || char === "'" || char === '"' || char === '$' || char === ' ') {
        output += char;
      } else if (char === 'n') {
        output += '\n';
      } else {
        fail("has an escape sequence Laravel Rust can't read");
      }

      escaped = false;
    } else if (strongQuote) {
      if (char === "'") {
        strongQuote = false;
      } else {
        output += char;
      }
    } else if (mode !== 'none') {
      if (isAlphanumeric(char)) {
        name += char;
      } else if (mode === 'block') {
        if (char === '{' && name === '') {
          mode = 'escapedBlock';
        } else {
          output += substitute(name, environment, substitutions);
          name = '';

          if (char === '$') {
            mode = 'block';
          } else {
            mode = 'none';
            output += char;
          }
        }
      } else if (char === '}') {
        mode = 'none';
        output += substitute(name, environment, substitutions);
        name = '';
      } else {
        name += char;
      }
    } else if (char === '$') {
      mode = 'block';
    } else if (weakQuote) {
      if (char === '"') {
        weakQuote = false;
      } else if (char === '\\') {
        escaped = true;
      } else {
        output += char;
      }
    } else if (char === "'") {
      strongQuote = true;
    } else if (char === '"') {
      weakQuote = true;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === ' ' || char === '\t') {
      expectingEnd = true;
    } else {
      output += char;
    }
  }

  if (mode === 'escapedBlock') {
    fail('has a ${ without a closing }');
  }

  if (strongQuote || weakQuote) {
    fail('has no closing quote');
  }

  return output + substitute(name, environment, substitutions);
}

const KEY_START = /^[A-Za-z_]/;
const KEY = /^[A-Za-z0-9_.]*/;

/** dotenvy's `parse_line`: the variable and its value, or nothing for a blank line or a comment. */
function parseLine(line: string, environment: Record<string, string>, substitutions: Substitutions): [string, string] | undefined {
  let rest = trimStart(trimEnd(line));

  if (rest === '' || rest.startsWith('#')) {
    return undefined;
  }

  // Until the line is known to be an assignment, its text may be a value
  // (a password pasted on its own line), so the error doesn't quote it.
  const notAssignment = () => parseError('A line of the environment file is not a variable assignment');
  const parseKey = () => {
    if (!KEY_START.test(rest)) {
      throw notAssignment();
    }

    const key = rest.match(KEY)![0];
    rest = rest.slice(key.length);
    return key;
  };

  let key = parseKey();
  rest = trimStart(rest);

  if (key === 'export' && !rest.startsWith('=')) {
    key = parseKey();
    rest = trimStart(rest);
  }

  if (!rest.startsWith('=')) {
    throw notAssignment();
  }

  rest = trimStart(rest.slice(1));

  if (rest === '' || rest.startsWith('#')) {
    substitutions.set(key, undefined);
    return [key, ''];
  }

  const value = parseValue(rest, environment, substitutions, key);
  substitutions.set(key, value);

  return [key, value];
}

/**
 * The variables Laravel Rust gets from an `.env` file, given the process's
 * own variables (`environment`, which `${VAR}` reads first). The first value
 * of each variable wins. Throws an error named `DotenvyParseError` for a file Laravel Rust
 * refuses to start with.
 */
export function loadDotenvyFile(content: string, environment: Record<string, string> = {}): Record<string, string> {
  const substitutions: Substitutions = new Map();
  // A Map, so any variable name works, `__proto__` included.
  const result = new Map<string, string>();

  for (const line of logicalLines(content.replace(/^﻿/, ''))) {
    const parsed = parseLine(line, environment, substitutions);

    if (parsed && !result.has(parsed[0])) {
      result.set(parsed[0], parsed[1]);
    }
  }

  return Object.fromEntries(result);
}

/** Characters a value can have without quotes, read back as written. */
const UNQUOTED = /^[A-Za-z0-9_.,:/@%+=-]*$/;

/**
 * Writes variables as an `.env` file that Laravel Rust reads back exactly,
 * for `env:pull` and the containers' `.env`. phpdotenv's writer
 * (`toEnvFileContent`) can't be used: dotenvy rejects a tab outside quotes,
 * drops a trailing carriage return, and never closes a single-quoted value
 * that ends with a backslash. Values are written as they are when they only
 * have characters that mean nothing to dotenvy, and otherwise in double
 * quotes, the only quotes with escapes: `\\`, `\"`, `\$`, and `\n` for a new
 * line. Any other character, a tab or a carriage return included, is kept
 * as it is inside them.
 */
export function toDotenvyFileContent(vars: Record<string, string>): string {
  return Object.keys(vars)
    .sort()
    .map((key) => {
      const value = vars[key];

      if (UNQUOTED.test(value)) {
        return `${key}=${value}`;
      }

      return `${key}="${value.replace(/[\\"$]/g, (char) => `\\${char}`).replace(/\n/g, '\\n')}"`;
    })
    .join('\n');
}
