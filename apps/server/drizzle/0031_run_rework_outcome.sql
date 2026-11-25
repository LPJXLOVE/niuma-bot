ALTER TABLE "runs" ADD COLUMN "rework_of_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "rework_kind" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "outcome_source" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "outcome_at" timestamp with time zone;