ALTER TABLE "providers" ADD COLUMN "image_models" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "image_price_usd" real;