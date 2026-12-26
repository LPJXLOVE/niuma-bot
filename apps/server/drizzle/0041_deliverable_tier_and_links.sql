ALTER TABLE "artifacts" ADD COLUMN "tier" text DEFAULT 'deliverable' NOT NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "url" text;