CREATE TABLE "ai_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"thread_id" uuid NOT NULL,
	"role" text NOT NULL,
	"parts" jsonb NOT NULL,
	"model" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cached_input_tokens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ai_threads" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"owner_key" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"last_message_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid NOT NULL,
	CONSTRAINT "ai_threads_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "ai_threads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "ai_messages_tenant_idx" ON "ai_messages" ("tenant_id");--> statement-breakpoint
CREATE INDEX "ai_messages_thread_idx" ON "ai_messages" ("tenant_id","thread_id","id");--> statement-breakpoint
CREATE INDEX "ai_threads_tenant_idx" ON "ai_threads" ("tenant_id");--> statement-breakpoint
CREATE INDEX "ai_threads_owner_active_idx" ON "ai_threads" ("tenant_id","owner_key","last_message_at","id");--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_thread_fk" FOREIGN KEY ("tenant_id","thread_id") REFERENCES "ai_threads"("tenant_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_threads" ADD CONSTRAINT "ai_threads_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "ai_messages_tenant_select" ON "ai_messages" AS PERMISSIVE FOR SELECT TO public USING (("ai_messages"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_messages_tenant_insert" ON "ai_messages" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("ai_messages"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_messages_tenant_update" ON "ai_messages" AS PERMISSIVE FOR UPDATE TO public USING (("ai_messages"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("ai_messages"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_messages_tenant_delete" ON "ai_messages" AS PERMISSIVE FOR DELETE TO public USING (("ai_messages"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_threads_tenant_select" ON "ai_threads" AS PERMISSIVE FOR SELECT TO public USING (("ai_threads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_threads_tenant_insert" ON "ai_threads" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("ai_threads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_threads_tenant_update" ON "ai_threads" AS PERMISSIVE FOR UPDATE TO public USING (("ai_threads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("ai_threads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "ai_threads_tenant_delete" ON "ai_threads" AS PERMISSIVE FOR DELETE TO public USING (("ai_threads"."tenant_id" = (select nullif(current_setting('app.tenant_id', true), '')::uuid)));