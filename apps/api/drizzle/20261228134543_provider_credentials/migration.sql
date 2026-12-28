CREATE TABLE "provider_credential_defaults" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"kind" text NOT NULL,
	"unit_id" uuid,
	"credential_id" uuid NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid NOT NULL,
	CONSTRAINT "provider_credential_defaults_scope_key" UNIQUE NULLS NOT DISTINCT("tenant_id","kind","unit_id")
);
--> statement-breakpoint
ALTER TABLE "provider_credential_defaults" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "provider_credentials" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"kind" text NOT NULL,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"fields" jsonb NOT NULL,
	"sealed_fields" text NOT NULL,
	"hints" jsonb NOT NULL,
	"last_used_at" timestamp(3) with time zone,
	"last_error" text,
	"last_error_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid NOT NULL,
	CONSTRAINT "provider_credentials_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "provider_credentials" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "provider_credential_defaults_credential_idx" ON "provider_credential_defaults" ("tenant_id","credential_id");--> statement-breakpoint
CREATE INDEX "provider_credential_defaults_unit_idx" ON "provider_credential_defaults" ("tenant_id","unit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_credentials_name_idx" ON "provider_credentials" ("tenant_id","kind","name");--> statement-breakpoint
ALTER TABLE "provider_credential_defaults" ADD CONSTRAINT "provider_credential_defaults_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_credential_defaults" ADD CONSTRAINT "provider_credential_defaults_unit_fk" FOREIGN KEY ("tenant_id","unit_id") REFERENCES "organizational_units"("tenant_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_credential_defaults" ADD CONSTRAINT "provider_credential_defaults_credential_fk" FOREIGN KEY ("tenant_id","credential_id") REFERENCES "provider_credentials"("tenant_id","id");--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "provider_credential_defaults_tenant_select" ON "provider_credential_defaults" AS PERMISSIVE FOR SELECT TO public USING (("provider_credential_defaults"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "provider_credential_defaults_tenant_insert" ON "provider_credential_defaults" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("provider_credential_defaults"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "provider_credential_defaults_tenant_update" ON "provider_credential_defaults" AS PERMISSIVE FOR UPDATE TO public USING (("provider_credential_defaults"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("provider_credential_defaults"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "provider_credential_defaults_tenant_delete" ON "provider_credential_defaults" AS PERMISSIVE FOR DELETE TO public USING (("provider_credential_defaults"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "provider_credentials_tenant_select" ON "provider_credentials" AS PERMISSIVE FOR SELECT TO public USING (("provider_credentials"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "provider_credentials_tenant_insert" ON "provider_credentials" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("provider_credentials"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "provider_credentials_tenant_update" ON "provider_credentials" AS PERMISSIVE FOR UPDATE TO public USING (("provider_credentials"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("provider_credentials"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "provider_credentials_tenant_delete" ON "provider_credentials" AS PERMISSIVE FOR DELETE TO public USING (("provider_credentials"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));