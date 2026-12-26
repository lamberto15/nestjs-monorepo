import type { Principal } from '../../iam/auth/principal.js';
import { ApprovalsAgentTools } from './approvals.tools.js';

describe('ApprovalsAgentTools', () => {
  it('delegates to ApprovalsService.page() with pending status and caller visibility', async () => {
    const page = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const tools = new ApprovalsAgentTools({ page } as never);
    const user = { kind: 'user', id: 'u-1', tenantId: 't-1' } as Principal;

    await tools.listPendingApprovals(
      { assignedToMe: true, limit: 15 },
      {},
      user,
    );

    expect(page).toHaveBeenCalledWith(user, {
      status: 'pending',
      assignedToMe: 'true',
      limit: '15',
    });
  });
});
