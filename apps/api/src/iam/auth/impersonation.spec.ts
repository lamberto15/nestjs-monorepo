import { notWhileImpersonating } from './impersonation.js';
import type { RequestPrincipal, UserPrincipal } from './principal.js';

describe('notWhileImpersonating', () => {
  const user = { kind: 'user', id: 'u1' } as UserPrincipal;
  const acting: UserPrincipal = {
    ...user,
    impersonator: { id: 'a1', email: 'admin@example.com' },
  };
  // Outside a request `t()` answers the text's key.
  const refusal = (message: string) =>
    expect.objectContaining({
      status: 403,
      response: { code: 'not_while_impersonating', message },
    });

  it('refuses an administrator acting as someone else, with one code', () => {
    expect(() => notWhileImpersonating(acting)).toThrow(
      refusal('auth.notWhileImpersonating'),
    );
    expect(() => notWhileImpersonating(acting, 'other.text')).toThrow(
      refusal('other.text'),
    );
  });

  it('lets the person themself and an API client through', () => {
    const client = { kind: 'client', id: 'c1' } as RequestPrincipal;
    expect(() => notWhileImpersonating(user)).not.toThrow();
    expect(() => notWhileImpersonating(client)).not.toThrow();
  });
});
