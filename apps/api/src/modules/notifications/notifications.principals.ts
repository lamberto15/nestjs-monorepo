import { ForbiddenException } from '@nestjs/common';
import { notWhileImpersonating } from '../../iam/auth/impersonation.js';
import type { Principal, UserPrincipal } from '../../iam/auth/principal.js';

/** The signed-in person: devices and quiet hours are theirs alone (not an API client's, not while an administrator acts as them). */
export function person(principal: Principal): UserPrincipal {
  if (principal.kind !== 'user') {
    throw new ForbiddenException('This belongs to people, not API clients.');
  }
  notWhileImpersonating(principal);
  return principal;
}
