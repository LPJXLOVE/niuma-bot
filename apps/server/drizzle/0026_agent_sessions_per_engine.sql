-- 群聊：agent_sessions 里以 Bot ID 为键的旧记录 → 改成「<botId>:<引擎>」
UPDATE "conversations" c SET "agent_sessions" = (
  SELECT COALESCE(jsonb_object_agg(CASE WHEN b."id" IS NOT NULL AND b."engine" <> 'model' THEN b."id" || ':' || b."engine" ELSE kv.key END, kv.value), '{}'::jsonb)
  FROM jsonb_each(c."agent_sessions") kv LEFT JOIN "bots" b ON b."id" = kv.key
)
WHERE EXISTS (SELECT 1 FROM jsonb_each(c."agent_sessions") kv JOIN "bots" b ON b."id" = kv.key AND b."engine" <> 'model');--> statement-breakpoint
-- 单聊：旧的 agent_session_id → agent_sessions['engine:<当前引擎>']（历史上无法确知归属，按当前引擎认领；认错了运行时会自动改开新会话）
UPDATE "conversations" c SET "agent_sessions" = c."agent_sessions" || jsonb_build_object('engine:' || b."engine", c."agent_session_id")
FROM "bots" b
WHERE b."id" = c."bot_id" AND c."agent_session_id" IS NOT NULL AND b."engine" <> 'model'
  AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(c."agent_sessions") k WHERE k LIKE 'engine:%');--> statement-breakpoint
UPDATE "conversations" SET "agent_session_id" = NULL WHERE "agent_session_id" IS NOT NULL;
