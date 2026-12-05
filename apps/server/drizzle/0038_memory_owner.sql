ALTER TABLE "conversation_episodes" ADD COLUMN "owner_user_id" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "owner_user_id" text;--> statement-breakpoint
ALTER TABLE "user_profiles" ADD COLUMN "owner_user_id" text;
--> statement-breakpoint
-- Attribute only transcripts whose user messages all name one real author.
WITH owners AS (
  SELECT conversation_id, min(author_user_id) AS uid FROM messages WHERE role = 'user'
  GROUP BY conversation_id HAVING count(DISTINCT author_user_id) = 1 AND count(*) = count(author_user_id)
)
UPDATE memories m SET owner_user_id = o.uid FROM owners o WHERE m.conversation_id = o.conversation_id;
--> statement-breakpoint
WITH owners AS (
  SELECT conversation_id, min(author_user_id) AS uid FROM messages WHERE role = 'user'
  GROUP BY conversation_id HAVING count(DISTINCT author_user_id) = 1 AND count(*) = count(author_user_id)
)
UPDATE conversation_episodes e SET owner_user_id = o.uid FROM owners o WHERE e.conversation_id = o.conversation_id;
--> statement-breakpoint
-- Legacy records without provenance may be attributed only in a one-person team.
WITH single_member AS (SELECT team_id, min(user_id) AS uid FROM memberships GROUP BY team_id HAVING count(*) = 1)
UPDATE user_profiles p SET owner_user_id = s.uid FROM single_member s WHERE p.team_id = s.team_id;
--> statement-breakpoint
WITH single_member AS (SELECT team_id, min(user_id) AS uid FROM memberships GROUP BY team_id HAVING count(*) = 1)
UPDATE memories m SET owner_user_id = s.uid FROM bots b JOIN single_member s ON s.team_id = b.team_id
WHERE m.bot_id = b.id AND m.owner_user_id IS NULL AND m.conversation_id IS NULL;
