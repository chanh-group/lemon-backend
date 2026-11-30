CREATE TABLE "call_history_hidden_for_users" (
	"call_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"hidden_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "call_history_hidden_for_users_call_id_user_id_pk" PRIMARY KEY("call_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "call_history_hidden_for_users" ADD CONSTRAINT "call_history_hidden_for_users_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_history_hidden_for_users" ADD CONSTRAINT "call_history_hidden_for_users_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_history_hidden_user_idx" ON "call_history_hidden_for_users" USING btree ("user_id");