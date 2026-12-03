import { describe, expect, it } from 'vitest';
import { loadGodotenvFile, parseGodotenvFile, toGodotenvFileContent, toGodotenvValue } from '../src/godotenv';

// The expected values are what godotenv 1.5.1 (`godotenv.UnmarshalBytes`)
// returns for the same input.
describe('parseGodotenvFile', () => {
  const parse = (content: string) => ({ ...parseGodotenvFile(content) });

  it('keeps the last value of a variable', () => {
    expect(parse('A=1\nA=2')).toEqual({ A: '2' });
  });

  it('reads export, spaces around =, and a comment only after whitespace, the last one', () => {
    expect(parse('export A=1\nB = 2 # comment\nC=x#y\nD=a #b #c')).toEqual({ A: '1', B: '2', C: 'x#y', D: 'a #b' });
  });

  it('keeps single-quoted values as written, and unescapes double-quoted ones', () => {
    expect(parse("A='lit $B \\n'\nB=\"x\\ny\\$z\\\\w\"")).toEqual({ A: 'lit $B \\n', B: 'x\ny$z\\w' });
  });

  it('fills in ${NAME} and $NAME from earlier lines only, and nothing for an unknown one', () => {
    expect(parse('B=bee\nA=${B}-$B-${b}-\\$B-${LATER}\nLATER=x')).toEqual({ A: 'bee-bee-${b}-$B-', B: 'bee', LATER: 'x' });
    // A new app's MAIL_FROM_NAME refers to APP_NAME, so their order matters.
    expect(parse('MAIL_FROM_NAME="${APP_NAME} Support"\nAPP_NAME="My App"')).toEqual({ APP_NAME: 'My App', MAIL_FROM_NAME: ' Support' });
  });

  it('reads quoted values over several lines, empty values, YAML-style keys, and CRLF', () => {
    expect(parse('A="multi\nline"\nB=2')).toEqual({ A: 'multi\nline', B: '2' });
    expect(parse('A="x" # c\nB=')).toEqual({ A: 'x', B: '' });
    expect(parse('A:yaml')).toEqual({ A: 'yaml' });
    expect(parse('A=1\r\nB=2\r\n')).toEqual({ A: '1', B: '2' });
  });

  it("throws godotenv's errors, which Laravel Go refuses to start with", () => {
    expect(() => parse('A="unterminated')).toThrow('unterminated quoted value "unterminated');
    expect(() => parse('A-B=1')).toThrow('unexpected character "-" in variable name');
    expect(() => parse('É=1')).toThrow('unexpected character');
  });

  it("ignores the process's variables: Laravel Go sets them over the file's", () => {
    expect(loadGodotenvFile('A=${HOME}', { HOME: '/root' })).toEqual({ A: '' });
  });
});

describe('toGodotenvValue', () => {
  it('writes each value so godotenv reads it back exactly', () => {
    const values = ['plain', '', 'two words', 'p$ss', "it's", 'ends with "', 'ends with \\', "'quoted'", 'line\nbreak', 'cr\r', ' # not a comment'];

    for (const value of values) {
      const written = toGodotenvValue(value);
      expect(written, value).toBeDefined();
      expect(parseGodotenvFile(`X=${written}\nAFTER=1`), value).toEqual({ X: value, AFTER: '1' });
    }
  });

  it("gives up on a value no quoting reads back: one that ends with \" or \\ and has a ' and a line break", () => {
    expect(toGodotenvValue("it's\n\"")).toBeUndefined();
    expect(toGodotenvFileContent({ A: 'ok', B: "it's\n\"" })).toBe("A=ok\n# B is left out: Laravel Go can't read its value back from a .env file.");
  });
});
