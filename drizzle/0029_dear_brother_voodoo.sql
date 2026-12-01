ALTER TABLE "messages" DROP CONSTRAINT "messages_content_chk";--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "call_id" uuid;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_call_id_uq" ON "messages" USING btree ("call_id") WHERE "messages"."call_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_call_ref_chk" CHECK (("messages"."kind"::text = 'CALL') = ("messages"."call_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_call_body_chk" CHECK ("messages"."kind"::text <> 'CALL' OR "messages"."body" IS NULL);--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_content_chk" CHECK ("messages"."body" IS NOT NULL OR "messages"."kind"::text IN ('IMAGE', 'VIDEO', 'AUDIO', 'FILE', 'CALL'));