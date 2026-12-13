CREATE INDEX "approvals_run_idx" ON "approvals" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "approvals_bot_status_idx" ON "approvals" USING btree ("bot_id","status");--> statement-breakpoint
CREATE INDEX "approvals_conv_status_idx" ON "approvals" USING btree ("conversation_id","status");--> statement-breakpoint
CREATE INDEX "bots_team_idx" ON "bots" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "memberships_user_idx" ON "memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "memories_bot_idx" ON "memories" USING btree ("bot_id");--> statement-breakpoint
CREATE INDEX "reviews_team_status_idx" ON "reviews" USING btree ("team_id","status");--> statement-breakpoint
CREATE INDEX "reviews_conv_idx" ON "reviews" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "routines_bot_idx" ON "routines" USING btree ("bot_id");--> statement-breakpoint
CREATE INDEX "runs_conv_created_idx" ON "runs" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "runs_status_idx" ON "runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "skills_bot_idx" ON "skills" USING btree ("bot_id");