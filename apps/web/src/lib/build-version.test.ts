import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildName,
  buildStatus,
  fetchBuild,
  validBuild,
} from './build-version';
const sha = 'a'.repeat(40);
const build = { sha, version: '1.2.3' };
afterEach(() => vi.unstubAllGlobals());
describe('build identity', () => {
  it('bypasses HTTP cache when comparing with deployed content', async () => {
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => build,
    }));
    vi.stubGlobal('fetch', mockFetch);
    await expect(fetchBuild('/version.json')).resolves.toEqual(build);
    expect(mockFetch).toHaveBeenCalledWith('/version.json', {
      cache: 'no-store',
    });
  });
  it('treats missing metadata as unknown, not current', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false })),
    );
    await expect(fetchBuild('/health/version')).resolves.toBeUndefined();
  });
  it('validates commit identities', () => {
    expect(validBuild(build)).toEqual(build);
    // An API or a page from before there was a version.
    expect(validBuild({ sha })).toEqual({ sha, version: '' });
    expect(validBuild({ sha: 'latest' })).toBeUndefined();
    expect(validBuild(null)).toBeUndefined();
  });
  it('names a build by its version and commit, or its commit alone', () => {
    expect(buildName(build)).toBe(`1.2.3 (${sha})`);
    expect(buildName(build, 12)).toBe('1.2.3 (aaaaaaaaaaaa)');
    expect(buildName({ sha, version: '' }, 12)).toBe('aaaaaaaaaaaa');
  });
  it('does not confuse deployed with newest GitHub commit', () => {
    expect(buildStatus(build, { sha, version: '' })).toBe('current');
    // The same version, built from another commit.
    expect(buildStatus(build, { ...build, sha: 'b'.repeat(40) })).toBe('stale');
    expect(buildStatus(build, undefined)).toBe('unknown');
    expect(buildStatus(undefined, build)).toBe('unknown');
  });
});
