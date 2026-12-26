CREATE TABLE "retention_unit_policies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"rule" text NOT NULL,
	"unit_id" uuid NOT NULL,
	"days" integer NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_run_at" timestamp(3) with time zone,
	"last_count" integer,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "retention_unit_policies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "retention_unit_policies_rule_unit_idx" ON "retention_unit_policies" ("tenant_id","rule","unit_id");--> statement-breakpoint
CREATE INDEX "retention_unit_policies_enabled_idx" ON "retention_unit_policies" ("tenant_id","enabled");--> statement-breakpoint
CREATE INDEX "retention_unit_policies_unit_id_idx" ON "retention_unit_policies" ("tenant_id","unit_id");--> statement-breakpoint
ALTER TABLE "retention_unit_policies" ADD CONSTRAINT "retention_unit_policies_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "retention_unit_policies" ADD CONSTRAINT "retention_unit_policies_unit_fk" FOREIGN KEY ("tenant_id","unit_id") REFERENCES "organizational_units"("tenant_id","id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "retention_unit_policies_tenant_select" ON "retention_unit_policies" AS PERMISSIVE FOR SELECT TO public USING (("retention_unit_policies"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "retention_unit_policies_tenant_insert" ON "retention_unit_policies" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("retention_unit_policies"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "retention_unit_policies_tenant_update" ON "retention_unit_policies" AS PERMISSIVE FOR UPDATE TO public USING (("retention_unit_policies"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("retention_unit_policies"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "retention_unit_policies_tenant_delete" ON "retention_unit_policies" AS PERMISSIVE FOR DELETE TO public USING (("retention_unit_policies"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));