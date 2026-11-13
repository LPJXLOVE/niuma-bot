CREATE TABLE "audit_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"actor_name" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"summary" text NOT NULL,
	"detail" jsonb,
	"status" text DEFAULT 'ok' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "input_tokens" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "output_tokens" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "cost_usd" real;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_team_time_idx" ON "audit_logs" USING btree ("team_id","created_at");--> statement-breakpoint
-- 回填已有任务的用量
UPDATE "runs" SET "input_tokens" = COALESCE(("usage"->>'inputTokens')::numeric::int, COALESCE(("usage"->>'input_tokens')::numeric::int, 0) + COALESCE(("usage"->>'cache_read_input_tokens')::numeric::int, 0) + COALESCE(("usage"->>'cache_creation_input_tokens')::numeric::int, 0)), "output_tokens" = COALESCE(("usage"->>'outputTokens')::numeric::int, ("usage"->>'output_tokens')::numeric::int, 0), "cost_usd" = ("usage"->>'costUsd')::real WHERE "usage" IS NOT NULL AND jsonb_typeof("usage") = 'object';
