ALTER TABLE "calls" ADD COLUMN "owner_instance_id" uuid;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "lease_expires_at" timestamp with time zone;