ALTER TABLE "bots" ALTER COLUMN "max_steps" SET DEFAULT 0;--> statement-breakpoint
-- 之前的默认值是 30，现在默认不限制：把还停在旧默认值上的 Bot 一并改成不限制（自己设过别的值的保持不变）
UPDATE "bots" SET "max_steps" = 0 WHERE "max_steps" = 30;
