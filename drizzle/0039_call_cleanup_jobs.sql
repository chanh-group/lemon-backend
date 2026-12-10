CREATE TYPE "public"."call_cleanup_operation" AS ENUM('RELEASE_LOCK', 'REMOVE_PARTICIPANT', 'DELETE_ROOM');--> statement-breakpoint
CREATE TABLE "call_cleanup_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"call_kind" "call_kind" NOT NULL,
	"call_id" uuid NOT NULL,
	"user_id" uuid,
	"join_attempt_id" uuid,
	"operation" "call_cleanup_operation" NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "call_cleanup_target_uq" UNIQUE NULLS NOT DISTINCT("call_kind","call_id","operation","user_id","join_attempt_id"),
	CONSTRAINT "call_cleanup_target_chk" CHECK (("call_cleanup_jobs"."operation" = 'DELETE_ROOM' AND "call_cleanup_jobs"."user_id" IS NULL AND "call_cleanup_jobs"."join_attempt_id" IS NULL)
        OR ("call_cleanup_jobs"."operation" IN ('RELEASE_LOCK', 'REMOVE_PARTICIPANT') AND "call_cleanup_jobs"."user_id" IS NOT NULL
          AND ("call_cleanup_jobs"."call_kind" = 'DIRECT' OR "call_cleanup_jobs"."join_attempt_id" IS NOT NULL)))
);
--> statement-breakpoint
CREATE INDEX "call_cleanup_pending_idx" ON "call_cleanup_jobs" USING btree ("call_kind","next_attempt_at");