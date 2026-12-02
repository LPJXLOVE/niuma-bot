CREATE TABLE "wecom_conversations" (
	"conversation_id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"wecom_user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wecom_links" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"user_id" text NOT NULL,
	"wecom_user_id" text NOT NULL,
	"name" text,
	"active_bot_id" text,
	"active_conversation_id" text,
	"notify" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "wecom_conversations" ADD CONSTRAINT "wecom_conversations_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wecom_conversations" ADD CONSTRAINT "wecom_conversations_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wecom_links" ADD CONSTRAINT "wecom_links_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wecom_links" ADD CONSTRAINT "wecom_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wecom_team_user_idx" ON "wecom_links" USING btree ("team_id","wecom_user_id");
