CREATE TABLE "fanouts" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"asker_bot_id" text NOT NULL,
	"tasks" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "parent_conversation_id" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "board" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "fanout_id" text;--> statement-breakpoint
ALTER TABLE "fanouts" ADD CONSTRAINT "fanouts_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;