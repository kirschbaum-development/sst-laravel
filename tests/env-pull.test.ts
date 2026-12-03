import { describe, expect, it } from 'vitest';
import { findUnwritableGoValues } from '../bin/commands/env-pull';

describe('findUnwritableGoValues', () => {
  it('names the values Laravel Go cannot read back from a .env file, and only those', () => {
    expect(findUnwritableGoValues({
      PLAIN: 'value',
      QUOTES: 'it\'s "quoted"',
      MULTILINE: '-----BEGIN\nabc\n-----END',
      BOTH: 'it\'s\n"',
    })).toEqual(['BOTH']);
    expect(findUnwritableGoValues({ A: 'x' })).toEqual([]);
  });
});
