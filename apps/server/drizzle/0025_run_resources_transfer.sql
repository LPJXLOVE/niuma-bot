ALTER TABLE "runs" ADD COLUMN "resources" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "transfer" boolean DEFAULT false NOT NULL;