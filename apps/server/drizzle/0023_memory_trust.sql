ALTER TABLE "memories" ADD COLUMN "trust" text DEFAULT 'trusted' NOT NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "trust_note" text;