ALTER TABLE "users" ADD COLUMN "identity_protected" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- Before this migration a session cutoff was written only by an admin
-- changing a PIN or email. Keep that evidence even if no login remains.
-- Paying for a booking or being assigned a task does not imply a sign-in.
UPDATE "users" SET "identity_protected" = true
WHERE "sessions_valid_after" IS NOT NULL
   OR "password_hash" IS NOT NULL
   OR "email_verified" IS NOT NULL
   OR "email_unverified"
   OR "id" IN (
     SELECT "user_id" FROM "accounts"
     UNION ALL SELECT "user_id" FROM "sessions"
     UNION ALL SELECT "user_id" FROM "member_invites" WHERE "used_at" IS NOT NULL
     UNION ALL SELECT "created_by" FROM "member_invites"
     UNION ALL SELECT "changed_by" FROM "audit_log"
     UNION ALL SELECT "created_by" FROM "bookings"
     UNION ALL SELECT "created_by" FROM "expenses"
     UNION ALL SELECT "created_by" FROM "option_sets"
     UNION ALL SELECT "uploaded_by" FROM "booking_attachments"
     UNION ALL SELECT "uploaded_by" FROM "expense_attachments"
     UNION ALL SELECT "uploaded_by" FROM "option_images"
   );
