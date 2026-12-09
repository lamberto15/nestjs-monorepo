CREATE TABLE "handoffs" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"code_challenge" text NOT NULL,
	"method" text,
	"created_at" timestamp(3) with time zone NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "handoffs_expires_at_idx" ON "handoffs" ("expires_at");