import { nativeRedirect, nativeState } from './native-redirect.js';

describe('nativeRedirect', () => {
  it('hands the app its code with its own `state`, and leaves out what it did not send', () => {
    expect(
      nativeRedirect('com.example.app:/auth', { code: 'c', state: 'a b&c' }),
    ).toBe('com.example.app:/auth?code=c&state=a+b%26c');
    expect(
      nativeRedirect('http://127.0.0.1:8123/callback', {
        error: 'sign_in_failed',
        state: undefined,
      }),
    ).toBe('http://127.0.0.1:8123/callback?error=sign_in_failed');
  });
});

describe('nativeState', () => {
  it('takes up to 512 printable ASCII characters, as the package', () => {
    expect(nativeState.safeParse('xyz-123_~!').success).toBe(true);
    for (const state of ['', 'a b', 'é', 'x'.repeat(513)]) {
      expect(nativeState.safeParse(state).success).toBe(false);
    }
  });
});
