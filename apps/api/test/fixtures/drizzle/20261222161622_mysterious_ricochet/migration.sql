DROP INDEX "generated_items_search_idx";--> statement-breakpoint
DROP INDEX "test_record_items_search_idx";--> statement-breakpoint
ALTER TABLE "generated_items" ADD COLUMN "title_match_key" text GENERATED ALWAYS AS (lower(trim("title"))) STORED;--> statement-breakpoint
ALTER TABLE "test_record_items" ADD COLUMN "title_match_key" text GENERATED ALWAYS AS (lower(trim("title"))) STORED;--> statement-breakpoint
CREATE INDEX "generated_items_title_match_idx" ON "generated_items" ("tenant_id","title_match_key","id");--> statement-breakpoint
CREATE INDEX "test_record_items_title_match_idx" ON "test_record_items" ("tenant_id","title_match_key","id");