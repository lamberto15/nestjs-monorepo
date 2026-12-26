CREATE TABLE "feed_events" (
	"id" uuid PRIMARY KEY,
	"position" bigint NOT NULL,
	"type" text NOT NULL,
	"data" jsonb NOT NULL,
	"occurred_at" timestamp(3) with time zone NOT NULL,
	"tenant_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "feed_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "feed_heads" (
	"position" bigint DEFAULT 0 NOT NULL,
	"tenant_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "feed_heads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "feed_events_position_idx" ON "feed_events" ("tenant_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "feed_heads_tenant_idx" ON "feed_heads" ("tenant_id");--> statement-breakpoint
ALTER TABLE "feed_events" ADD CONSTRAINT "feed_events_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "feed_heads" ADD CONSTRAINT "feed_heads_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "feed_events_tenant_select" ON "feed_events" AS PERMISSIVE FOR SELECT TO public USING (("feed_events"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "feed_events_tenant_insert" ON "feed_events" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("feed_events"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "feed_events_tenant_update" ON "feed_events" AS PERMISSIVE FOR UPDATE TO public USING (("feed_events"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("feed_events"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "feed_events_tenant_delete" ON "feed_events" AS PERMISSIVE FOR DELETE TO public USING (("feed_events"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "feed_heads_tenant_select" ON "feed_heads" AS PERMISSIVE FOR SELECT TO public USING (("feed_heads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "feed_heads_tenant_insert" ON "feed_heads" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("feed_heads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "feed_heads_tenant_update" ON "feed_heads" AS PERMISSIVE FOR UPDATE TO public USING (("feed_heads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("feed_heads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "feed_heads_tenant_delete" ON "feed_heads" AS PERMISSIVE FOR DELETE TO public USING (("feed_heads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));