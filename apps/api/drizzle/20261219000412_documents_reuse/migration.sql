ALTER TABLE "documents" ADD COLUMN "brand" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "record_updated_at" timestamp(3) with time zone;