ALTER TABLE "artifacts" ADD COLUMN "tier" text DEFAULT 'deliverable' NOT NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "url" text;--> statement-breakpoint
UPDATE "artifacts"
SET "tier" = 'working'
WHERE "kind" = 'file'
  AND "tier" = 'deliverable'
  AND NOT EXISTS (SELECT 1 FROM "settings" WHERE "key" LIKE 'artifact-pin:%:' || "artifacts"."id")
  AND (
    coalesce("path", '') LIKE '/workspace/screenshots/%'
    OR "title" ~* '^(shot|frame)[-_]?[0-9]+\.(png|jpe?g|webp)$'
    OR coalesce("path", "title") ~* '\.(json|jsonl|ndjson|log|ya?ml|toml|lock|map|tmp|bak|ini|cfg)$'
  );