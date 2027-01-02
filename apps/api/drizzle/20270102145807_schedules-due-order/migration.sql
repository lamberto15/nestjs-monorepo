DROP INDEX "record_schedules_next_run_at_idx";--> statement-breakpoint
CREATE INDEX "record_schedules_next_run_at_idx" ON "record_schedules" ("next_run_at","tenant_id") WHERE "status" = 'active';