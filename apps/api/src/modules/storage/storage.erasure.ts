import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { requireTenantId } from '../../core/tenancy/tenant-scope.js';
import {
  PersonalData,
  type PersonalDataSection,
  type PersonalDataSubject,
} from '../../iam/personal-data/personal-data.js';
import {
  TENANT_EVENTS,
  type TenantErasingEvent,
} from '../../iam/tenants/tenants.events.js';
import {
  RETENTION_EVENTS,
  type RetentionFilesReleasedEvent,
} from '../retention/retention.events.js';
import { isTenantFileKey } from './storage.keys.js';
import { StoredFiles } from './storage.release.js';

/**
 * What is erased takes its files: every file under the tenant's prefix with
 * the tenant, every file under the account's (its picture, its data
 * exports) with the account, and the files of rows a retention rule purged.
 * Released in the erase's transaction, deleted after its commit
 * (StoredFiles): an erase that rolls back keeps them.
 */
@PersonalData({ name: 'account-files', scopes: ['account'] })
@Injectable()
export class StorageErasure implements PersonalDataSection {
  private readonly logger = new Logger('Storage');

  constructor(private readonly files: StoredFiles) {}

  /** In TenantsService.purge()'s transaction; an error stops the erase. */
  @OnEvent(TENANT_EVENTS.erasing, { suppressErrors: false })
  async tenantErasing({ tenantId }: TenantErasingEvent) {
    await this.files.releaseTenant(tenantId);
  }

  async erase({ userId }: PersonalDataSubject) {
    await this.files.releaseAccount(userId);
  }

  /**
   * In a retention batch's transaction and tenant; an error rolls the batch
   * back. Only the tenant's own files: a row naming another key never
   * deletes it.
   */
  @OnEvent(RETENTION_EVENTS.filesReleased, { suppressErrors: false })
  async retentionReleased({ rule, keys }: RetentionFilesReleasedEvent) {
    const tenantId = requireTenantId('Releasing retained files');
    const own = keys.filter((key) => isTenantFileKey(tenantId, key));
    if (own.length < keys.length) {
      this.logger.warn('Retention named files outside the tenant: kept', {
        rule,
        tenant: tenantId,
        kept: keys.length - own.length,
      });
    }
    await this.files.release(own);
  }
}
