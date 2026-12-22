DROP INDEX "attachment_texts_search_idx";--> statement-breakpoint
DROP INDEX "comments_mentions_idx";--> statement-breakpoint
DROP INDEX "custom_field_values_values_idx";--> statement-breakpoint
ALTER TABLE "legal_holds" ADD COLUMN "erased_user_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "account_deletions" ADD COLUMN "kept_mailed_at" timestamp(3) with time zone;--> statement-breakpoint
-- One phone, one row: registrations at once could store a token twice. The last seen stays.
DELETE FROM "messaging_devices" AS "a" USING "messaging_devices" AS "b"
WHERE "a"."token_index" = "b"."token_index"
  AND ("a"."last_seen_at", "a"."id") < ("b"."last_seen_at", "b"."id");--> statement-breakpoint
DROP INDEX "messaging_devices_token_index_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_devices_token_index_idx" ON "messaging_devices" ("token_index");--> statement-breakpoint
CREATE INDEX "automation_runs_done_idx" ON "automation_runs" ("tenant_id","rule_id","created_at") WHERE "status" = 'succeeded';--> statement-breakpoint
-- A directory's passwords were kept in clear among its SCIM attributes, under the name it gave them (`password`, `Password`).
-- FORCE binds the owner too: lifted, or no row would be found.
ALTER TABLE "scim_users" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "scim_users" SET "attributes" = "attributes" - ARRAY(SELECT "name" FROM jsonb_object_keys("attributes") AS "name" WHERE lower("name") = 'password')
WHERE EXISTS (SELECT 1 FROM jsonb_object_keys("attributes") AS "name" WHERE lower("name") = 'password');--> statement-breakpoint
ALTER TABLE "scim_users" FORCE ROW LEVEL SECURITY;
