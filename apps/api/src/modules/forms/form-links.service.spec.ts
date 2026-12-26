import { Test } from '@nestjs/testing';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { FormPublicLinksService } from './form-links.service.js';

describe('FormPublicLinksService', () => {
  it('takes no link from an administrator acting as someone else', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [FormPublicLinksService],
    })
      .useMocker(() => ({}))
      .compile();
    const acting = {
      kind: 'user',
      id: 'u1',
      impersonator: { id: 'a1', email: 'a@b.c' },
    } as UserPrincipal;
    await expect(
      moduleRef.get(FormPublicLinksService).create(acting, 'f1', {}),
    ).rejects.toMatchObject({ response: { code: 'not_while_impersonating' } });
  });
});
