ALTER TABLE "approvals" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "approval_rules" jsonb DEFAULT '[]'::jsonb NOT NULL;