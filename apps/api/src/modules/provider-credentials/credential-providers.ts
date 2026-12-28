import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { z } from 'zod';
import {
  CREDENTIAL_PROVIDER,
  type CredentialAdapter,
  type CredentialProviderDeclaration,
} from './credential-provider.js';

/** One field of a provider's form. */
export interface CredentialField {
  name: string;
  title: string;
  description: string | null;
  required: boolean;
  secret: boolean;
  /** The values it may take, when it is one of a list. */
  options: string[] | null;
}

export interface DeclaredCredentialProvider extends Omit<
  CredentialProviderDeclaration,
  'kind' | 'fields'
> {
  kind: string;
  schema: z.ZodObject;
  fields: CredentialField[];
  adapter: CredentialAdapter<unknown, Record<string, unknown>>;
}

/** The providers modules declared with `@CredentialProvider()`, found at start. */
@Injectable()
export class CredentialProviders implements OnModuleInit {
  private readonly declared = new Map<string, DeclaredCredentialProvider>();

  constructor(private readonly discovery: DiscoveryService) {}

  onModuleInit() {
    for (const wrapper of this.discovery.getProviders({
      metadataKey: CREDENTIAL_PROVIDER.KEY,
    })) {
      const { kind, fields, ...declaration } =
        this.discovery.getMetadataByDecorator(CREDENTIAL_PROVIDER, wrapper)!;
      const id = `${kind.key}/${declaration.key}`;
      if (this.declared.has(id)) {
        throw new Error(`The credential provider ${id} is declared twice.`);
      }
      this.declared.set(id, {
        ...declaration,
        kind: kind.key,
        schema: fields,
        fields: formFields(id, fields, declaration.secrets),
        adapter: wrapper.instance as DeclaredCredentialProvider['adapter'],
      });
    }
  }

  all(): DeclaredCredentialProvider[] {
    return [...this.declared.values()].sort(
      (a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label),
    );
  }

  find(kind: string, provider: string) {
    return this.declared.get(`${kind}/${provider}`);
  }
}

/** The form's fields, read from the schema: a provider says each thing once. */
export function formFields(
  id: string,
  schema: z.ZodObject,
  secrets: readonly string[],
): CredentialField[] {
  const { properties = {}, required = [] } = z.toJSONSchema(schema, {
    io: 'input',
  }) as {
    properties?: Record<
      string,
      { type?: string; title?: string; description?: string; enum?: string[] }
    >;
    required?: string[];
  };
  const unknown = secrets.filter((field) => !Object.hasOwn(properties, field));
  if (secrets.length === 0 || unknown.length > 0) {
    throw new Error(
      `${id}: \`secrets\` names its secret fields, at least one (${unknown.join(', ') || 'none given'}).`,
    );
  }
  return Object.entries(properties).map(([name, field]) => {
    if (field.type !== 'string') {
      throw new Error(`${id}.${name}: a credential's field is a text.`);
    }
    return {
      name,
      title: field.title ?? name,
      description: field.description ?? null,
      required: required.includes(name),
      secret: secrets.includes(name),
      options: field.enum ?? null,
    };
  });
}
