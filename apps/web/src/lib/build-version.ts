declare const __APP_GIT_SHA__: string;
declare const __APP_VERSION__: string;
export const loadedSha = __APP_GIT_SHA__;

/** The commit says which build it is; the version, when there is one, names it for people. */
export interface Build {
  sha: string;
  version: string;
}
export const loadedBuild = validBuild({
  sha: loadedSha,
  version: __APP_VERSION__,
});

export function validBuild(value: unknown): Build | undefined {
  if (!value || typeof value !== 'object' || !('sha' in value))
    return undefined;
  const { sha } = value;
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) return undefined;
  const version = 'version' in value ? value.version : '';
  return { sha, version: typeof version === 'string' ? version : '' };
}

/** `1.2.3 (<commit>)`, or the commit alone. */
export function buildName({ sha, version }: Build, digits = sha.length) {
  const commit = sha.slice(0, digits);
  return version ? `${version} (${commit})` : commit;
}

export function buildStatus(loaded?: Build, served?: Build) {
  if (!loaded || !served) return 'unknown' as const;
  return loaded.sha === served.sha ? ('current' as const) : ('stale' as const);
}

export async function fetchBuild(url: string): Promise<Build | undefined> {
  const response = await fetch(url, { cache: 'no-store' });
  return response.ok ? validBuild(await response.json()) : undefined;
}
