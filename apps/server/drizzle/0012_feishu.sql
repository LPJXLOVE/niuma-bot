CREATE TABLE "feishu_chats" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"chat_type" text DEFAULT 'p2p' NOT NULL,
	"active_bot_id" text,
	"active_conversation_id" text
);
--> statement-breakpoint
CREATE TABLE "feishu_conversations" (
	"conversation_id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"reply_to" text
);
--> statement-breakpoint
CREATE TABLE "feishu_links" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"user_id" text NOT NULL,
	"open_id" text NOT NULL,
	"name" text,
	"p2p_chat_id" text,
	"notify" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "feishu_chats" ADD CONSTRAINT "feishu_chats_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_conversations" ADD CONSTRAINT "feishu_conversations_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_conversations" ADD CONSTRAINT "feishu_conversations_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_links" ADD CONSTRAINT "feishu_links_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_links" ADD CONSTRAINT "feishu_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "feishu_team_chat_idx" ON "feishu_chats" USING btree ("team_id","chat_id");--> statement-breakpoint
CREATE UNIQUE INDEX "feishu_team_open_idx" ON "feishu_links" USING btree ("team_id","open_id");