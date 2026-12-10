CREATE TYPE "public"."call_kind" AS ENUM('DIRECT', 'GROUP');--> statement-breakpoint
CREATE TYPE "public"."call_participant_state" AS ENUM('INVITED', 'ACCEPTED', 'JOINED', 'DECLINED', 'MISSED', 'RECONNECTING', 'LEFT');--> statement-breakpoint
ALTER TYPE "public"."call_status" ADD VALUE 'GROUP_INIT';--> statement-breakpoint
ALTER TYPE "public"."call_status" ADD VALUE 'GROUP_ACTIVE';--> statement-breakpoint
CREATE TABLE "call_participants" (
	"call_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"state" "call_participant_state" DEFAULT 'INVITED' NOT NULL,
	"is_host" boolean DEFAULT false NOT NULL,
	"invited_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"joined_at" timestamp with time zone,
	"left_at" timestamp with time zone,
	"join_attempt_id" uuid,
	CONSTRAINT "call_participants_call_id_user_id_pk" PRIMARY KEY("call_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "calls" ALTER COLUMN "callee_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "kind" "call_kind" DEFAULT 'DIRECT' NOT NULL;--> statement-breakpoint
ALTER TABLE "call_participants" ADD CONSTRAINT "call_participants_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_participants" ADD CONSTRAINT "call_participants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_participants_user_call_idx" ON "call_participants" USING btree ("user_id","call_id");--> statement-breakpoint
CREATE INDEX "call_participants_call_state_idx" ON "call_participants" USING btree ("call_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "call_participants_join_attempt_uq" ON "call_participants" USING btree ("join_attempt_id") WHERE "call_participants"."join_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "call_one_host" ON "call_participants" USING btree ("call_id") WHERE "call_participants"."is_host" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "calls_group_open_uq" ON "calls" USING btree ("conversation_id") WHERE "calls"."kind" = 'GROUP' AND "calls"."status" <> 'COMPLETED';--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_kind_callee_chk" CHECK (("calls"."kind" = 'DIRECT' AND "calls"."callee_id" IS NOT NULL)
        OR ("calls"."kind" = 'GROUP' AND "calls"."callee_id" IS NULL));--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_kind_status_chk" CHECK (("calls"."kind" = 'DIRECT' AND "calls"."status"::text IN
        ('INITIATED', 'RINGING', 'ACCEPTED', 'REJECTED', 'MISSED', 'CANCELLED', 'COMPLETED', 'FAILED'))
        OR ("calls"."kind" = 'GROUP' AND "calls"."status"::text IN
        ('GROUP_INIT', 'GROUP_ACTIVE', 'COMPLETED')));