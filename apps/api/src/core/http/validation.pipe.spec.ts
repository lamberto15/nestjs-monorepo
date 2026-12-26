import { nulPath } from './validation.pipe.js';

describe('nulPath', () => {
  it('gives the path to a text or a key with a NUL character, however deep', () => {
    expect(nulPath({ a: 'b', c: [1, null, true, { d: '' }] })).toBeUndefined();
    expect(nulPath('a\0b')).toEqual([]);
    expect(nulPath({ lines: ['a', { note: 'a\0b' }] })).toEqual([
      'lines',
      '1',
      'note',
    ]);
    expect(nulPath({ extra: { 'a\0b': 1 } })).toEqual(['extra', 'a\0b']);
    // Nested deeper than the call stack, as a body of 100 KB may be.
    const deep = `${'['.repeat(50_000)}"\\u0000"${']'.repeat(50_000)}`;
    expect(nulPath(JSON.parse(deep))).toHaveLength(50_000);
  });
});
