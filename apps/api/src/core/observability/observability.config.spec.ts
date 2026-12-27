import { observabilityConfig } from './observability.config.js';

describe('observability config', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('refuses one NestJS Observe key without the other', () => {
    vi.stubEnv('OBSERVE_APP_KEY', 'key');
    vi.stubEnv('OBSERVE_APP_SECRET', '');
    expect(() => observabilityConfig()).toThrow(/needs both/);
    vi.stubEnv('OBSERVE_APP_SECRET', 'secret');
    expect(observabilityConfig()).toMatchObject({ observeKey: 'key' });
  });

  it("records each call of the app's services outside production, or when told to", () => {
    const methods = (environment: string, setting: string) => {
      vi.stubEnv('NODE_ENV', environment);
      vi.stubEnv('NESTRIX_METHODS', setting);
      return observabilityConfig().nestrixMethods;
    };
    expect(methods('development', '')).toBe(true);
    expect(methods('production', '')).toBe(false);
    expect(methods('production', 'on')).toBe(true);
    expect(methods('development', 'off')).toBe(false);
  });

  it('names the release by its version and commit, or by the one it has', () => {
    const release = (version: string, sha: string) => {
      vi.stubEnv('APP_VERSION', version);
      vi.stubEnv('GIT_SHA', sha);
      return observabilityConfig().release;
    };
    const sha = 'a'.repeat(40);
    expect(release('1.2.3', sha)).toBe('1.2.3+aaaaaaaaaaaa');
    expect(release('', sha)).toBe(sha);
    expect(release('1.2.3', '')).toBe('1.2.3');
    expect(release('', '')).toBeUndefined();
  });
});
