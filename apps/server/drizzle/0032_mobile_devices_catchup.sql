-- 手机设备（a6867c8）只改了 schema.ts，没有生成迁移：开发环境用 db:push 建了表，
-- 但桌面版和服务器部署是跑迁移的，没有这张表，打开「云电脑与设备」页就报 500。
-- 写成可重复执行：已经手动 db:push 过这张表的库也能顺利跑完。
CREATE TABLE IF NOT EXISTS "mobile_devices" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"name" text NOT NULL,
	"driver" text DEFAULT 'adb' NOT NULL,
	"os" text DEFAULT 'android' NOT NULL,
	"serial" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "mobile_devices" ADD CONSTRAINT "mobile_devices_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mobile_devices_team_serial_idx" ON "mobile_devices" USING btree ("team_id","serial");
