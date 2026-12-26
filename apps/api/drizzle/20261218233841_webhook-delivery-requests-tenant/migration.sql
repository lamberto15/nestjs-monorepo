ALTER TABLE "webhook_delivery_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "webhook_delivery_requests" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
-- Each existing row takes the tenant of its delivery's API client (the package keeps the client's id as the delivery's tenant).
UPDATE "webhook_delivery_requests" AS "r" SET "tenant_id" = "c"."tenant_id" FROM "nest_webhooks"."deliveries" AS "d", "api_clients" AS "c" WHERE "d"."id" = "r"."delivery_id" AND "c"."id"::text = "d"."tenant";--> statement-breakpoint
-- A row whose delivery or client is gone has no tenant: the nightly retention would delete it anyway.
DELETE FROM "webhook_delivery_requests" WHERE "tenant_id" IS NULL;--> statement-breakpoint
ALTER TABLE "webhook_delivery_requests" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "webhook_delivery_requests_tenant_idx" ON "webhook_delivery_requests" ("tenant_id","delivery_id");--> statement-breakpoint
ALTER TABLE "webhook_delivery_requests" ADD CONSTRAINT "webhook_delivery_requests_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "webhook_delivery_requests_tenant_select" ON "webhook_delivery_requests" AS PERMISSIVE FOR SELECT TO public USING (("webhook_delivery_requests"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "webhook_delivery_requests_tenant_insert" ON "webhook_delivery_requests" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("webhook_delivery_requests"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "webhook_delivery_requests_tenant_update" ON "webhook_delivery_requests" AS PERMISSIVE FOR UPDATE TO public USING (("webhook_delivery_requests"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("webhook_delivery_requests"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "webhook_delivery_requests_tenant_delete" ON "webhook_delivery_requests" AS PERMISSIVE FOR DELETE TO public USING (("webhook_delivery_requests"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));