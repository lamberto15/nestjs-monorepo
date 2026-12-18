CREATE INDEX "generated_items_created_at_idx" ON "generated_items" ("tenant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "generated_items_updated_at_idx" ON "generated_items" ("tenant_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "generated_items_title_sort_idx" ON "generated_items" ("tenant_id","title","id");--> statement-breakpoint
CREATE INDEX "generated_items_status_sort_idx" ON "generated_items" ("tenant_id","status","id");--> statement-breakpoint
CREATE INDEX "generated_items_due_on_sort_idx" ON "generated_items" ("tenant_id","due_on","id");--> statement-breakpoint
CREATE INDEX "test_notes_created_at_idx" ON "test_notes" ("tenant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "test_notes_updated_at_idx" ON "test_notes" ("tenant_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "test_numbered_items_created_at_idx" ON "test_numbered_items" ("tenant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "test_numbered_items_updated_at_idx" ON "test_numbered_items" ("tenant_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "test_referenced_items_created_at_idx" ON "test_referenced_items" ("tenant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "test_referenced_items_updated_at_idx" ON "test_referenced_items" ("tenant_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "test_stages_created_at_idx" ON "test_stages" ("tenant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "test_stages_updated_at_idx" ON "test_stages" ("tenant_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "test_record_items_created_at_idx" ON "test_record_items" ("tenant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "test_record_items_updated_at_idx" ON "test_record_items" ("tenant_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "test_record_items_title_sort_idx" ON "test_record_items" ("tenant_id","title","id");--> statement-breakpoint
CREATE INDEX "test_record_items_code_sort_idx" ON "test_record_items" ("tenant_id","code","id");