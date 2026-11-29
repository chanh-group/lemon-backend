ALTER TABLE "story_mutes" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "story_mutes" CASCADE;--> statement-breakpoint
-- shortcut: bỏ ADD COLUMN "stories"."media_size_bytes" vì cột đã tồn tại trên DB từ trước (drift),
-- snapshot đã ghi nhận cột này nên diff các migration sau sẽ sạch; upgrade khi DB được dựng lại từ đầu
CREATE INDEX "participants_active_idx" ON "conversation_participants" USING btree ("conversation_id") WHERE "conversation_participants"."left_at" IS NULL;--> statement-breakpoint
CREATE INDEX "conversations_direct_active_idx" ON "conversations" USING btree ("direct_key") WHERE "conversations"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "stories_feed_idx" ON "stories" USING btree ("user_id","created_at" DESC NULLS LAST) WHERE "stories"."deleted_at" IS NULL AND "stories"."archived_at" IS NULL;