CREATE TABLE "journal_entries" (
	"id" uuid DEFAULT uuidv7(),
	"subject" text NOT NULL,
	"record_id" uuid,
	"at" timestamp(3) with time zone DEFAULT now(),
	"kind" text NOT NULL,
	"text" text,
	"data" jsonb,
	"author" text NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "journal_entries_pkey" PRIMARY KEY("tenant_id","record_id","at","id")
) PARTITION BY RANGE ("at"); -- by hand: drizzle-kit has no PARTITION BY (core/database/README.md, "Tables split by month")
--> statement-breakpoint
ALTER TABLE "journal_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "journal_entries_tenant_select" ON "journal_entries" AS PERMISSIVE FOR SELECT TO public USING (("journal_entries"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "journal_entries_tenant_insert" ON "journal_entries" AS PERMISSIVE FOR INSERT TO public WITH CHECK (("journal_entries"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "journal_entries_tenant_update" ON "journal_entries" AS PERMISSIVE FOR UPDATE TO public USING (("journal_entries"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid))) WITH CHECK (("journal_entries"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "journal_entries_tenant_delete" ON "journal_entries" AS PERMISSIVE FOR DELETE TO public USING (("journal_entries"."tenant_id" = (nullif(current_setting('app.tenant_id', true), '')::uuid)));