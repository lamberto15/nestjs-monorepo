import { AgentFunction } from '@nestjs/ai';
import { Can, Policy } from '@nestjs/authorization';
import { Injectable, type Provider } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AGENT_FUNCTION_METADATA,
  AiAssistantTools,
  AiToolChecks,
  AiWriteProposal,
  CAN_ANYONE_METADATA,
  CAN_METADATA,
} from './ai.tools.js';

@Policy()
class FakePolicy {
  read() {
    return true;
  }
  update() {
    return true;
  }
}

describe('AiToolChecks', () => {
  const boot = async (...providers: Provider[]) => {
    const moduleRef = await Test.createTestingModule({
      imports: [DiscoveryModule],
      providers: [AiToolChecks, ...providers],
    }).compile();
    await moduleRef.init();
    await moduleRef.close();
  };

  it('matches the metadata keys written by @AgentFunction() and @Can()', () => {
    class Probe {
      @AgentFunction({ name: 'probe' })
      @Can(FakePolicy, 'read')
      a() {}

      @Can.Anyone()
      b() {}
    }
    const a = Object.getOwnPropertyDescriptor(Probe.prototype, 'a')!
      .value as object;
    const b = Object.getOwnPropertyDescriptor(Probe.prototype, 'b')!
      .value as object;
    expect(Reflect.getMetadata(AGENT_FUNCTION_METADATA, a)).toBeDefined();
    expect(Reflect.getMetadata(CAN_METADATA, a)).toBeDefined();
    expect(Reflect.getMetadata(CAN_ANYONE_METADATA, b)).toBeDefined();
  });

  it('accepts read-only agent functions with @Can() or @Can.Anyone()', async () => {
    @Injectable()
    class GoodTools {
      @AgentFunction({ name: 'good_read' })
      @Can(FakePolicy, 'read')
      read() {
        return { ok: true };
      }

      @AgentFunction({ name: 'good_anyone' })
      @Can.Anyone()
      anyone() {
        return { ok: true };
      }
    }
    await expect(boot(GoodTools)).resolves.toBeUndefined();
  });

  it('refuses an agent function without @Can() or @Can.Anyone()', async () => {
    @Injectable()
    class UnguardedTools {
      @AgentFunction({ name: 'open_fn' })
      open() {
        return { ok: true };
      }
    }
    await expect(boot(UnguardedTools)).rejects.toThrow(
      /UnguardedTools\.open: declares no @Can\(\) or @Can\.Anyone\(\)/,
    );
  });

  it('refuses an agent function requiring a write ability without @AiWriteProposal()', async () => {
    @Injectable()
    class WriteTools {
      @AgentFunction({ name: 'mutate_fn' })
      @Can(FakePolicy, 'update')
      mutate() {
        return { ok: true };
      }
    }
    await expect(boot(WriteTools)).rejects.toThrow(
      /WriteTools\.mutate: asks for write ability update without @AiWriteProposal\(\)/,
    );
  });

  it('accepts a write-ability agent function explicitly marked @AiWriteProposal()', async () => {
    @Injectable()
    class ConfirmedWriteTools {
      @AgentFunction({ name: 'propose_mutate_fn' })
      @AiWriteProposal()
      @Can(FakePolicy, 'update')
      proposeMutate() {
        return { status: 'approval_required' };
      }
    }
    await expect(boot(ConfirmedWriteTools)).resolves.toBeUndefined();
  });
});

describe('AiAssistantTools', () => {
  it('returns catalog permissions, strips tenantId from roles, and filters settings by query', async () => {
    const catalog = {
      view: vi.fn().mockReturnValue([{ subject: 'Role', actions: [] }]),
      systemJobsView: vi.fn().mockReturnValue([]),
    };
    const roles = {
      list: vi.fn().mockResolvedValue([
        {
          id: 'role-1',
          key: 'administrator',
          name: 'Administrator',
          description: 'All access',
          system: true,
          tenantId: 'secret-tenant-id',
          permissions: [],
          members: 1,
        },
      ]),
    };
    const settings = {
      effective: vi.fn().mockResolvedValue([
        {
          key: 'ai.enabled',
          label: 'AI helper',
          description: 'Enable AI',
          flag: false,
          secret: false,
          scopes: ['tenant'],
          value: true,
          source: 'tenant',
          default: false,
          canEdit: true,
        },
        {
          key: 'auth.mfaRequired',
          label: 'Require MFA',
          description: 'Enforce two-factor',
          flag: false,
          secret: false,
          scopes: ['tenant'],
          value: false,
          source: 'default',
          default: false,
          canEdit: true,
        },
      ]),
    };

    const actions = {
      propose: vi.fn().mockResolvedValue({
        status: 'approval_required',
        actionId: 'act-1',
        action: 'settings.update',
        summary: 'Update setting',
        payload: {},
        expiresAt: new Date().toISOString(),
      }),
    };
    const tools = new AiAssistantTools(
      catalog as never,
      roles as never,
      settings as never,
      actions as never,
      {} as never,
      {} as never,
    );

    expect(tools.listPermissions()).toEqual({
      subjects: [{ subject: 'Role', actions: [] }],
      systemJobs: [],
    });

    const listedRoles = await tools.listRoles();
    expect(listedRoles.items).toEqual([
      {
        id: 'role-1',
        key: 'administrator',
        name: 'Administrator',
        description: 'All access',
        system: true,
        permissions: [],
        members: 1,
      },
    ]);
    expect('tenantId' in listedRoles.items[0]!).toBe(false);

    const filtered = await tools.listSettings({ q: 'mfa' }, {}, {} as never);
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]!.key).toBe('auth.mfaRequired');

    const prompt = tools.askUser({
      questions: [
        {
          id: 'topic',
          prompt: 'Which area should we inspect?',
          multiple: false,
          allowCustom: true,
          options: [
            { id: 'roles', label: 'Roles & permissions' },
            { id: 'audit', label: 'Recent audit logs' },
          ],
        },
      ],
    });
    expect(prompt.status).toBe('awaiting_user_response');
    expect(prompt.questions).toHaveLength(1);
  });
});
