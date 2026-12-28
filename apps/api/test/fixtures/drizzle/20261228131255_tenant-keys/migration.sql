CREATE TABLE "test_tenant_keys" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"name" text NOT NULL,
	"private_key" text NOT NULL,
	"tenant_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "test_tenant_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "test_tenant_keys_name_idx" ON "test_tenant_keys" ("tenant_id","name");--> statement-breakpoint
ALTER TABLE "test_tenant_keys" ADD CONSTRAINT "test_tenant_keys_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "test_tenant_keys_tenant_select" ON "test_tenant_keys" AS PERMISSIVE FOR SELECT TO public USING (("test_tenant_keys"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "test_tenant_keys_tenant_insert" ON "test_tenant_keys" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("test_tenant_keys"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "test_tenant_keys_tenant_update" ON "test_tenant_keys" AS PERMISSIVE FOR UPDATE TO public USING (("test_tenant_keys"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("test_tenant_keys"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "test_tenant_keys_tenant_delete" ON "test_tenant_keys" AS PERMISSIVE FOR DELETE TO public USING (("test_tenant_keys"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));