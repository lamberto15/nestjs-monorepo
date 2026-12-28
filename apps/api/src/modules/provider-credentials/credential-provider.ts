import type { Type } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import type { z } from 'zod';
import { declareSecrets, logRedaction } from '../../core/logging/redaction.js';

declare const CLIENT: unique symbol;

/**
 * What a credential is for (`sms`, `mail`, `speech`), and the type of the
 * client its providers give: a caller asks for the kind and never for a
 * provider, so a second provider of a kind changes no caller.
 */
export interface CredentialKind<Client> {
  readonly key: string;
  readonly [CLIENT]?: Client;
}

export const credentialKind = <Client>(key: string): CredentialKind<Client> =>
  Object.freeze({ key });

export interface CredentialProviderDeclaration<
  Client = unknown,
  Fields extends z.ZodObject = z.ZodObject,
> {
  kind: CredentialKind<Client>;
  /** The provider's name in the API and the table: `twilio`. Never changed once used. */
  key: string;
  /** Shown to the administrator: `Twilio`. */
  label: string;
  /**
   * What it takes: texts, or one of a list (`z.enum`). A field's `title` and
   * `description` (`.meta()`) are its label and hint in the form.
   */
  fields: Fields;
  /** The fields that are encrypted and never shown again. */
  secrets: readonly (keyof z.infer<Fields> & string)[];
}

/** What a class marked `@CredentialProvider()` does. */
export interface CredentialAdapter<Client, Values> {
  /** The client of these credentials, made for each use. */
  connect(values: Values): Client | Promise<Client>;
  /**
   * Asks the provider whether it takes them, before they are saved. Throws
   * CredentialRefusedError when it does not. Leave it out when the provider
   * has no cheap way to ask.
   */
  check?(values: Values): Promise<void>;
}

/** The provider said no to the credentials: the message is shown to who is saving them. */
export class CredentialRefusedError extends Error {}

const Declared =
  DiscoveryService.createDecorator<CredentialProviderDeclaration<any, any>>();

/** Where the registry reads the declarations. */
export const CREDENTIAL_PROVIDER = Declared;

/**
 * Declares a provider whose credentials a tenant (or the operators) can keep
 * in the database, on a provider of the module that owns it: nothing else
 * registers it.
 *
 * ```ts
 * @CredentialProvider({
 *   kind: SPEECH,
 *   key: 'acme',
 *   label: 'Acme Speech',
 *   fields: z.object({ apiKey: z.string().min(20).meta({ title: 'API key' }) }),
 *   secrets: ['apiKey'],
 * })
 * @Injectable()
 * export class AcmeSpeech { connect({ apiKey }: { apiKey: string }) { … } }
 * ```
 */
export const CredentialProvider =
  <Client, Fields extends z.ZodObject>(
    declaration: CredentialProviderDeclaration<Client, Fields>,
  ) =>
  (target: Type<CredentialAdapter<Client, z.infer<Fields>>>) => {
    // A request's body, logged whole by someone's debug line, still hides them.
    if (!logRedaction.frozen) {
      declareSecrets({
        fields: declaration.secrets.map((field) => `fields.${field}`),
      });
    }
    Declared(declaration)(target);
  };
