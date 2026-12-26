ALTER TABLE "push_devices" ADD COLUMN "session_id" text;--> statement-breakpoint
CREATE INDEX "push_devices_session_id_idx" ON "push_devices" ("session_id");