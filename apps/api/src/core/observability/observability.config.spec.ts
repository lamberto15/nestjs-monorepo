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
});
