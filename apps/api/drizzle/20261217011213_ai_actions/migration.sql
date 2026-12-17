CREATE TABLE "ai_actions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"owner_key" text NOT NULL,
	"action" text NOT NULL,
	"summary" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"decided_at" timestamp(3) with time zone,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_actions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "ai_actions_tenant_idx" ON "ai_actions" ("tenant_id");--> statement-breakpoint
CREATE INDEX "ai_actions_owner_idx" ON "ai_actions" ("tenant_id","owner_key","id");--> statement-breakpoint
ALTER TABLE "ai_actions" ADD CONSTRAINT "ai_actions_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "ai_actions_tenant_select" ON "ai_actions" AS PERMISSIVE FOR SELECT TO public USING (("ai_actions"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_actions_tenant_insert" ON "ai_actions" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("ai_actions"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_actions_tenant_update" ON "ai_actions" AS PERMISSIVE FOR UPDATE TO public USING (("ai_actions"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("ai_actions"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_actions_tenant_delete" ON "ai_actions" AS PERMISSIVE FOR DELETE TO public USING (("ai_actions"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));