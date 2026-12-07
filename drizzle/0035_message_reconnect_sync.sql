CREATE TABLE "message_sync_changes" (
	"conversation_id" uuid NOT NULL,
	"revision" bigint NOT NULL,
	"message_id" uuid NOT NULL,
	"viewer_id" uuid,
	"kind" text NOT NULL,
	CONSTRAINT "message_sync_changes_conversation_id_revision_pk" PRIMARY KEY("conversation_id","revision"),
	CONSTRAINT "message_sync_change_kind_chk" CHECK (
      ("message_sync_changes"."kind" IN ('created', 'updated') AND "message_sync_changes"."viewer_id" IS NULL)
      OR ("message_sync_changes"."kind" = 'hidden' AND "message_sync_changes"."viewer_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "message_sync_heads" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "message_sync_changes" ADD CONSTRAINT "message_sync_changes_conversation_id_message_sync_heads_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."message_sync_heads"("conversation_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_sync_heads" ADD CONSTRAINT "message_sync_heads_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;