CREATE INDEX "usage_meters_tenant_id_id_idx" ON "usage_meters" ("tenant_id","id");--> statement-breakpoint
CREATE INDEX "usage_meters_tenant_day_id_idx" ON "usage_meters" ("tenant_id","day","id");