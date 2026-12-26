import { randomBytes } from 'node:crypto';
import { HttpException, HttpStatus } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { BulkheadFullError, BulkheadPolicy } from '@nestjs/resilience';
import {
  InMemoryDisk,
  LocalDisk,
  S3Disk,
  type StorageDisk,
  type StorageModuleOptions,
  StorageServiceError,
} from '@nestjs/storage';
import type { httpConfig } from '../../core/http/http.config.js';
import { ProblemDetailsFilter } from '../../core/http/problem-details.filter.js';
import type { Secrets } from '../../core/secrets/secrets.service.js';
import {
  currentTenantScope,
  inRequest,
} from '../../core/tenancy/tenant-scope.js';
import { TenantShare } from '../../core/tenancy/tenant-share.js';
import type { storageConfig } from './storage.config.js';

/** The route that serves the local disk's signed URLs (FilesController). */
export const FILES_ROUTE = 'files';

/** How long a request's stream waits for its turn. */
const TURN_MS = 30_000;

/**
 * A stream goes to S3 in parts, each held in memory while it is sent (several
 * times over, by the copies of the client): thirty files of 25 MB sent through
 * one instance at once took 3 GB, and its memory limit killed it. So the
 * requests of a process send five at once, and those of one tenant three: a
 * stream is as slow as its sender, and a tenant's slow ones may not hold every
 * tenant's place. The next aren't read until their turn; one that would wait
 * too long is a 503 `server_busy`. A job's stream (an export) waits for none:
 * its queue has its own limit.
 */
export class LimitedS3Disk extends S3Disk {
  private readonly streams = new BulkheadPolicy({
    name: 'storage-streams',
    maxConcurrent: 5,
    maxQueue: 100,
    queueTimeout: TURN_MS,
  });
  private readonly shares = new TenantShare(3, TURN_MS);

  override async put(...[key, body, options]: Parameters<S3Disk['put']>) {
    const put = () => super.put(key, body, options);
    const bytes = typeof body === 'string' || body instanceof Uint8Array;
    if (bytes || !inRequest()) return put();
    const tenantId = currentTenantScope()?.tenantId;
    const end = tenantId
      ? await this.shares.take(tenantId).catch(busy)
      : undefined;
    try {
      return await this.streams.execute(put);
    } catch (error) {
      if (error instanceof BulkheadFullError) busy(error);
      throw error;
    } finally {
      end?.();
    }
  }
}

const later = (code: string, message: string, cause: unknown) =>
  new HttpException(
    { code, message, retryAfter: 5 },
    HttpStatus.SERVICE_UNAVAILABLE,
    { cause },
  );

function busy(cause: unknown): never {
  throw later('server_busy', 'The service is busy: try again shortly.', cause);
}

/**
 * A store that can't be reached, or asks for fewer requests, is a 503 to try
 * again. What it refuses for good (a wrong key, no such bucket) stays a 500:
 * a setting to correct.
 */
ProblemDetailsFilter.map(StorageServiceError, (error) =>
  ['NetworkError', 'Timeout', 'SlowDown'].includes(error.code) ||
  (error.upstreamStatus ?? 0) >= 500
    ? later(
        'storage_unavailable',
        'Files cannot be stored or read right now: try again shortly.',
        error,
      )
    : undefined,
);

/**
 * One private disk, `files` (the default, injected as `StorageDisk`).
 * Nothing on it is public: clients get short-lived signed URLs
 * (`disk.signedUrl(key)`, `disk.signedUpload(key, …)`). Locally the app
 * serves them at /files; on S3 they point at the bucket. Add disks here (a
 * public one behind a CDN, say) and inject them with `@InjectDisk('name')`.
 */
export async function createStorageOptions(
  config: ConfigType<typeof storageConfig>,
  http: ConfigType<typeof httpConfig>,
  secrets?: Secrets,
): Promise<StorageModuleOptions> {
  // STORAGE_SIGNING_KEYS when set. Otherwise one key made once and kept in
  // the database, so every instance honours the others' links; without
  // SecretsModule, a key of this process.
  const generate = () => randomBytes(32).toString('base64url');
  const signedUrls = {
    baseUrl: `${http.appUrl}/${FILES_ROUTE}`,
    keys: config.signingKeys.length
      ? config.signingKeys
      : [
          secrets
            ? await secrets.loadOrCreate('STORAGE_SIGNING_KEYS', generate)
            : generate(),
        ],
  };
  let files: StorageDisk;
  switch (config.driver) {
    case 's3': {
      if (!config.s3.bucket) {
        throw new Error('S3_BUCKET is required with STORAGE_DRIVER=s3');
      }
      files = new LimitedS3Disk({
        bucket: config.s3.bucket,
        region: config.s3.region,
        endpoint: config.s3.endpoint,
        forcePathStyle: config.s3.forcePathStyle,
        // Objects encrypted at rest by the store.
        serverSideEncryption: 'AES256',
        timeout: '60s',
        // The smallest parts S3 takes, one after another: see LimitedS3Disk.
        multipart: { partSize: 5 * 1024 * 1024, concurrency: 1 },
      });
      break;
    }
    case 'memory':
      files = new InMemoryDisk({ signedUrls });
      break;
    default:
      files = new LocalDisk({ root: config.root, signedUrls });
  }
  return { default: 'files', disks: { files } };
}
