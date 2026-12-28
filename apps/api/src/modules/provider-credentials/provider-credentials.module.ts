import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DiscoveryModule } from '@nestjs/core';
import { safeFetch } from '../../core/http/safe-fetch.js';
import { MailModule } from '../../core/mail/mail.module.js';
import { tenancyConfig } from '../../core/tenancy/tenancy.config.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { AuditModule } from '../../iam/audit/audit.module.js';
import { authConfig } from '../../iam/auth/auth.config.js';
import { CredentialProviders } from './credential-providers.js';
import { MailCredentials } from './mail/mail-credentials.js';
import {
  MAIL_PROVIDER_FETCH,
  PostmarkCredentials,
  ResendCredentials,
  SendGridCredentials,
  SesCredentials,
  SmtpCredentials,
} from './mail/mail-providers.js';
import { ProviderCredentialsController } from './provider-credentials.controller.js';
import { PROVIDER_CREDENTIAL_PERMISSIONS } from './provider-credentials.permissions.js';
import { ProviderCredentialPolicy } from './provider-credentials.policy.js';
import { ProviderCredentialsRepository } from './provider-credentials.repository.js';
import { ProviderCredentialsService } from './provider-credentials.service.js';
import { ProviderCredentials } from './provider-credentials.js';

/**
 * Credentials of outside providers kept in the database (README.md): the
 * routes under /provider-credentials, the mail providers' own, and
 * `ProviderCredentials`, which a module asks which one to use. A module that
 * talks to a provider imports this one and marks a class of its own
 * `@CredentialProvider()`. Needs QueuesModule, EncryptionModule, DatabaseModule,
 * TenancyModule and what AccessModule needs.
 */
@Module({
  imports: [
    ConfigModule.forFeature(tenancyConfig),
    ConfigModule.forFeature(authConfig),
    AccessModule.forFeature(PROVIDER_CREDENTIAL_PERMISSIONS),
    AuditModule,
    DiscoveryModule,
    MailModule,
  ],
  controllers: [ProviderCredentialsController],
  providers: [
    CredentialProviders,
    ProviderCredentials,
    ProviderCredentialsRepository,
    ProviderCredentialsService,
    ProviderCredentialPolicy,
    MailCredentials,
    {
      provide: MAIL_PROVIDER_FETCH,
      useFactory: () => safeFetch({ timeoutMs: 30_000, maxBytes: 64 * 1024 }),
    },
    SmtpCredentials,
    ResendCredentials,
    PostmarkCredentials,
    SendGridCredentials,
    SesCredentials,
  ],
  exports: [ProviderCredentials],
})
export class ProviderCredentialsModule {}
