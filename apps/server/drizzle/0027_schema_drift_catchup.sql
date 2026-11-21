CREATE TABLE "team_memories" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"content" text NOT NULL,
	"kind" text,
	"title" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "engine_override" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "team_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "provider_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "model_id" text;--> statement-breakpoint
ALTER TABLE "team_memories" ADD CONSTRAINT "team_memories_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_bot_created_idx" ON "runs" USING btree ("bot_id","created_at");--> statement-breakpoint
CREATE INDEX "runs_team_created_idx" ON "runs" USING btree ("team_id","created_at");