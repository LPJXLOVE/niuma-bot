ALTER TABLE "memories" ADD COLUMN IF NOT EXISTS "hit_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN IF NOT EXISTS "last_recalled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN IF NOT EXISTS "embedding" jsonb;--> statement-breakpoint
ALTER TABLE "team_memories" ADD COLUMN IF NOT EXISTS "hit_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "team_memories" ADD COLUMN IF NOT EXISTS "last_recalled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "team_memories" ADD COLUMN IF NOT EXISTS "embedding" jsonb;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "user_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL REFERENCES "teams"("id") ON DELETE cascade,
	"content" text NOT NULL,
	"title" text,
	"kind" text DEFAULT 'preference' NOT NULL,
	"source" text DEFAULT 'bot' NOT NULL,
	"trust" text DEFAULT 'trusted' NOT NULL,
	"trust_note" text,
	"hit_count" integer DEFAULT 0 NOT NULL,
	"last_recalled_at" timestamp with time zone,
	"embedding" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_profiles_team_idx" ON "user_profiles" ("team_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "conversation_episodes" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL REFERENCES "teams"("id") ON DELETE cascade,
	"bot_id" text NOT NULL REFERENCES "bots"("id") ON DELETE cascade,
	"conversation_id" text NOT NULL REFERENCES "conversations"("id") ON DELETE cascade,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"deliverables" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"keywords" text DEFAULT '' NOT NULL,
	"embedding" jsonb,
	"message_count" integer DEFAULT 0 NOT NULL,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "conv_episodes_conv_bot_uidx" ON "conversation_episodes" ("conversation_id", "bot_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conv_episodes_bot_time_idx" ON "conversation_episodes" ("bot_id", "last_message_at");
