CREATE TABLE "image_generations" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"bot_id" text,
	"run_id" text,
	"model" text NOT NULL,
	"cost_usd" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "image_generations" ADD CONSTRAINT "image_generations_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "image_generations_team_time_idx" ON "image_generations" USING btree ("team_id","created_at");