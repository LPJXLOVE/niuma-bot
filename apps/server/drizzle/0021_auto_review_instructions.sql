ALTER TABLE "approvals" ADD COLUMN "proposed_rule" text;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "proposed_replaces" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "allow_instructions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "block_instructions" jsonb DEFAULT '[]'::jsonb NOT NULL;