CREATE TABLE "usage_meters" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"meter" text NOT NULL,
	"day" date NOT NULL,
	"count" bigint NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "usage_meters" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "usage_meters_meter_day_idx" ON "usage_meters" ("tenant_id","meter","day");--> statement-breakpoint
CREATE INDEX "usage_meters_day_idx" ON "usage_meters" ("day");--> statement-breakpoint
ALTER TABLE "usage_meters" ADD CONSTRAINT "usage_meters_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "usage_meters_tenant_select" ON "usage_meters" AS PERMISSIVE FOR SELECT TO public USING (("usage_meters"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "usage_meters_tenant_insert" ON "usage_meters" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("usage_meters"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "usage_meters_tenant_update" ON "usage_meters" AS PERMISSIVE FOR UPDATE TO public USING (("usage_meters"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("usage_meters"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "usage_meters_tenant_delete" ON "usage_meters" AS PERMISSIVE FOR DELETE TO public USING (("usage_meters"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));