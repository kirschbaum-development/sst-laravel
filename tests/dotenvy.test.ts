import { describe, expect, it } from 'vitest';
import { loadDotenvyFile, toDotenvyFileContent } from '../src/dotenvy';

const parseError = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }

  throw new Error('expected a parse error');
};
import { toEnvFileContent } from '../src/dotenv';

describe('loadDotenvyFile', () => {
  // dotenvy 0.15.7's own tests (src/parse.rs), which Laravel Rust 0.1 uses.
  it('reads keys, quotes, and whitespace like dotenvy', () => {
    // Note the 5 spaces after KEY8=.
    expect(loadDotenvyFile(`
KEY=1
KEY2="2"
KEY3='3'
KEY4='fo ur'
KEY5="fi ve"
KEY6=s\\ ix
KEY7=
KEY8=     
KEY9=   # foo
KEY10  ="whitespace before ="
KEY11=    "whitespace after ="
export="export as key"
export   SHELL_LOVER=1
`)).toEqual({
      KEY: '1',
      KEY2: '2',
      KEY3: '3',
      KEY4: 'fo ur',
      KEY5: 'fi ve',
      KEY6: 's ix',
      KEY7: '',
      KEY8: '',
      KEY9: '',
      KEY10: 'whitespace before =',
      KEY11: 'whitespace after =',
      export: 'export as key',
      SHELL_LOVER: '1',
    });
  });

  it('skips comments', () => {
    expect(loadDotenvyFile('\n# foo=bar\n#    ')).toEqual({});
  });

  it.each(['  invalid    ', 'very bacon = yes indeed', '=value', '.Key=VALUE', '<><><>'])('rejects %j', (line) => {
    expect(parseError(() => loadDotenvyFile(line)).name).toBe('DotenvyParseError');
  });

  it('reads escapes like dotenvy', () => {
    expect(loadDotenvyFile([
      'KEY=my\\ cool\\ value',
      'KEY2=\\$sweet',
      'KEY3="awesome stuff \\"mang\\""',
      "KEY4='sweet $\\fgs'\\''fds'",
      'KEY5="\'\\"yay\\\\"\\ "stuff"',
      'KEY6="lol" #well you see when I say lol wh',
      'KEY7="line 1\\nline 2"',
    ].join('\n'))).toEqual({
      KEY: 'my cool value',
      KEY2: '$sweet',
      KEY3: 'awesome stuff "mang"',
      KEY4: "sweet $\\fgs'fds",
      KEY5: '\'"yay\\ stuff',
      KEY6: 'lol',
      KEY7: 'line 1\nline 2',
    });
  });

  it.each(['KEY=my uncool value', 'KEY2="why', "KEY3='please stop''", 'KEY4=h\\8u', 'VALUE=>\\f<', 'KEY1=>${KEY{<'])(
    'rejects the value of %j',
    (line) => {
      expect(parseError(() => loadDotenvyFile(line)).name).toBe('DotenvyParseError');
    },
  );

  it('substitutes variables like dotenvy', () => {
    expect(loadDotenvyFile('KEY=test\nKEY1="${KEY}"')).toEqual({ KEY: 'test', KEY1: 'test' });
    expect(loadDotenvyFile('KEY=">$KEY1<>${KEY2}<"')).toEqual({ KEY: '><><' });
    expect(loadDotenvyFile('KEY=>\\$KEY1<>\\${KEY2}<')).toEqual({ KEY: '>$KEY1<>${KEY2}<' });
    expect(loadDotenvyFile('KEY=">\\$KEY1<>\\${KEY2}<"')).toEqual({ KEY: '>$KEY1<>${KEY2}<' });
    expect(loadDotenvyFile("KEY='>${KEY1}<>$KEY2<'")).toEqual({ KEY: '>${KEY1}<>$KEY2<' });
    expect(loadDotenvyFile('KEY=VALUE\nKEY1=$KEY$KEY')).toEqual({ KEY: 'VALUE', KEY1: 'VALUEVALUE' });
    expect(loadDotenvyFile('KEY.Value=VALUE')).toEqual({ 'KEY.Value': 'VALUE' });
    expect(loadDotenvyFile('KEY=${KEY1}+KEY_VALUE\nKEY1=${KEY}+KEY1_VALUE')).toEqual({
      KEY: '+KEY_VALUE',
      KEY1: '+KEY_VALUE+KEY1_VALUE',
    });
    expect(loadDotenvyFile('KEY1=test_user\nKEY1_1=test_user_with_separator\nKEY=">$KEY1_1<>$KEY1}<>$KEY1{<"')).toEqual({
      KEY1: 'test_user',
      KEY1_1: 'test_user_with_separator',
      KEY: '>test_user_1<>test_user}<>test_user{<',
    });
    expect(loadDotenvyFile('KEY1=test_user\nKEY2=$KEY1_2\nKEY=>${KEY1}<>${KEY2}<')).toEqual({
      KEY1: 'test_user',
      KEY2: 'test_user_2',
      KEY: '>test_user<>test_user_2<',
    });
    expect(loadDotenvyFile('KEY2=$KEY1_2\nKEY=>${KEY1}<>${KEY2}<')).toEqual({ KEY2: '_2', KEY: '><>_2<' });
  });

  it("substitutes the process's variables first", () => {
    expect(loadDotenvyFile('KEY=">${KEY11}<"', { KEY11: 'test_user_env' })).toEqual({ KEY: '>test_user_env<' });
    expect(loadDotenvyFile('KEY11=test_user\nKEY=">${KEY11}<"', { KEY11: 'test_user_env' })).toEqual({
      KEY11: 'test_user',
      KEY: '>test_user_env<',
    });
  });

  // What the Laravel Rust 0.1.2 binary read from these files, measured.
  it.each([
    ['APP_NAME=a#b', 'a#b'],
    ['APP_NAME=a #b', 'a'],
    ['APP_NAME="x\ny"', 'x\ny'],
    ["APP_NAME='a\nb'", 'a\nb'],
    ['X=1\nAPP_NAME=${X}-z', '1-z'],
    ['X=1\nAPP_NAME=$X-z', '1-z'],
    ['X=1\nAPP_NAME="${X}-z"', '1-z'],
    ["X=1\nAPP_NAME='${X}-z'", '${X}-z'],
    ['APP_NAME=${MISSING}-z', '-z'],
    ['APP_NAME=${LATER}-z\nLATER=l', '-z'],
    ['export APP_NAME=exp', 'exp'],
    ['APP_NAME = spaced', 'spaced'],
    ['APP_NAME="q" # c', 'q'],
    ['APP_NAME=a\\$b', 'a$b'],
    ['APP_NAME="a\\$b"', 'a$b'],
    ['APP_NAME=p@ss$word', 'p@ss'],
    ['APP_NAME=FirstValue\nAPP_NAME=SecondValue', 'FirstValue'],
  ])('reads %j as Laravel Rust does', (content, expected) => {
    expect(loadDotenvyFile(content, { FROMPROC: 'proc' }).APP_NAME).toBe(expected);
  });

  it('reads the process variable a value refers to', () => {
    expect(loadDotenvyFile('APP_NAME=${FROMPROC}-z', { FROMPROC: 'proc' }).APP_NAME).toBe('proc-z');
  });

  it('keeps the first value but substitutes the last one', () => {
    expect(loadDotenvyFile('A=first\nA=second\nB=$A')).toEqual({ A: 'first', B: 'second' });
  });

  it('rejects an unquoted value with a space before more text', () => {
    expect(() => loadDotenvyFile('APP_NAME=a b')).toThrow(/APP_NAME/);
  });

  it('never puts the value in its errors', () => {
    expect(() => loadDotenvyFile('DB_PASSWORD=hunter2 secret')).toThrow(/^(?!.*hunter2)(?!.*secret).*DB_PASSWORD/);
    expect(() => loadDotenvyFile('DB_PASSWORD=sec\\ret')).toThrow(/^(?!.*sec)(?!.*ret).*DB_PASSWORD/);
  });

  it('removes a byte order mark and reads CRLF line endings', () => {
    expect(loadDotenvyFile('\uFEFFA=1\r\nB="two\r\nlines"\r\n')).toEqual({ A: '1', B: 'two\r\nlines' });
  });

  it('does not quote a line that is not an assignment', () => {
    expect(() => loadDotenvyFile('privateTokenNoEqual')).toThrow('A line of the environment file is not a variable assignment');
    expect(() => loadDotenvyFile('privateTokenNoEqual')).not.toThrow(/privateToken/);
  });

  it('reads any variable name', () => {
    const variables = loadDotenvyFile('__proto__=a\nconstructor=b');

    expect(Object.keys(variables)).toEqual(['__proto__', 'constructor']);
    expect(Object.getOwnPropertyDescriptor(variables, '__proto__')?.value).toBe('a');
  });

  it('reads back what toEnvFileContent writes', () => {
    const values = {
      PLAIN: 'Laravel',
      DOLLAR: 'pa$$word',
      HASH: 'a#b c',
      SINGLE: "it's",
      DOUBLE: 'say "hi"',
      BACKSLASH: 'C:\\path',
      BOTH: `it's $HOME "x" \\n`,
      REDIS: '!&#$^<>-Tok',
      NEWLINE: 'line1\nline2',
    };

    expect(loadDotenvyFile(toEnvFileContent(values))).toEqual(values);
  });
});

/** Values a vault or the ECS environment can hold, each of which must reach the app unchanged. */
export const DOTENVY_ROUND_TRIP_VALUES: Record<string, string> = {
  EMPTY: '',
  PLAIN: 'Laravel',
  URL: 'postgres://app:p%40ss@db.internal:5432/app?sslmode=verify-full',
  DOLLAR: 'pa$$word',
  HASH: 'a#b c',
  SINGLE: "it's",
  DOUBLE: 'say "hi"',
  BACKSLASH: 'C:\\path',
  TRAILING_BACKSLASH: 'ends\\',
  TAB: 'a\tb',
  TRAILING_CR: 'line\r',
  CRLF: 'one\r\ntwo',
  NEWLINE: 'line1\nline2',
  BOTH: `it's $HOME "x" \\n`,
  REDIS: '!&#$^<>-Tok',
  BRACES: '${NOT_A_REFERENCE}',
  UNICODE: 'café ☕',
  LEADING_SPACE: '  padded  ',
};

describe('toDotenvyFileContent', () => {
  it('writes values Laravel Rust reads back exactly', () => {
    expect(loadDotenvyFile(toDotenvyFileContent(DOTENVY_ROUND_TRIP_VALUES))).toEqual(DOTENVY_ROUND_TRIP_VALUES);
  });

  it('reads them back the same with process variables of the same names', () => {
    expect(loadDotenvyFile(toDotenvyFileContent(DOTENVY_ROUND_TRIP_VALUES), { HOME: '/root', NOT_A_REFERENCE: 'x' }))
      .toEqual(DOTENVY_ROUND_TRIP_VALUES);
  });

  it('writes plain values without quotes and sorts the variables', () => {
    expect(toDotenvyFileContent({ B: 'two', A: 'https://example.com/a-b_c' })).toBe('A=https://example.com/a-b_c\nB=two');
  });
});
