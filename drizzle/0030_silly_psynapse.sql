CREATE TYPE "public"."message_cleanup_status" AS ENUM('PENDING', 'PROCESSING', 'FAILED', 'COMPLETE');--> statement-breakpoint
CREATE TYPE "public"."revoked_content_category" AS ENUM('MESSAGE', 'ATTACHMENT', 'VOICE', 'STORY', 'UNKNOWN');--> statement-breakpoint
CREATE TABLE "message_cleanup_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bucket" text NOT NULL,
	"object_key" text NOT NULL,
	"status" "message_cleanup_status" DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"not_before" timestamp with time zone NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "message_tombstones" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"sender_id" uuid NOT NULL,
	"kind" "message_kind" NOT NULL,
	"content_category" "revoked_content_category" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversation_participants" DROP CONSTRAINT "conversation_participants_history_boundary_message_id_messages_id_fk";
--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_last_message_id_messages_id_fk";
--> statement-breakpoint
ALTER TABLE "message_hidden_for_users" DROP CONSTRAINT "message_hidden_for_users_message_id_messages_id_fk";
--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_reply_to_id_messages_id_fk";
--> statement-breakpoint
ALTER TABLE "conversation_participants" ADD COLUMN "last_read_message_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversation_participants" ADD COLUMN "history_boundary_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "message_tombstones" ADD CONSTRAINT "message_tombstones_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_tombstones" ADD CONSTRAINT "message_tombstones_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "message_cleanup_object_uq" ON "message_cleanup_jobs" USING btree ("bucket","object_key");--> statement-breakpoint
CREATE INDEX "message_cleanup_pending_idx" ON "message_cleanup_jobs" USING btree ("status","not_before");--> statement-breakpoint
CREATE INDEX "message_tombstones_timeline_idx" ON "message_tombstones" USING btree ("conversation_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);