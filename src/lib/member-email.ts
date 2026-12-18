import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { tables, transaction } from "@/db";
import { recordChanges, type Actor } from "./audit";
import { isAdmin } from "./authz";
import { AppError } from "./errors";
import { requireManageableMember } from "./member-identity";
import { isPlaceholderEmail } from "./placeholder-email";

const correction = z.object({
  trip_id: z.string().uuid(),
  user_id: z.string().min(1),
  // Bind the confirmation to the exact address and set of trips shown.
  expected_email: z.string().min(1),
  expected_trip_ids: z.array(z.string().uuid()).min(1),
  email: z.string().trim().toLowerCase().max(254).email("Enter a valid email address"),
}).strict();

const unavailable = "That email isn't available. Ask an admin for help.";

/** Correct an unclaimed roster entry in place. Never unlink or absorb another account. */
export async function changeMemberEmail(actor: Actor, input: unknown) {
  const data = correction.parse(input);
  const { email, user_id: id } = data;
  if (isPlaceholderEmail(email) || email.endsWith(".invalid")) {
    throw new AppError("Enter a real email address");
  }
  try {
    return await transaction(async (tx) => {
      const { member, tripIds } = await requireManageableMember(tx, actor, data.trip_id, id, "email");
      const expected = new Set(data.expected_trip_ids);
      if (member.email !== data.expected_email || tripIds.length !== expected.size ||
          tripIds.some((trip) => !expected.has(trip))) {
        throw new AppError("This member's details changed. Refresh and check the trips and address again.");
      }
      if (member.email.trim().toLowerCase() === email) throw new AppError("Enter a different email address");
      if (isAdmin({ email })) throw new AppError(unavailable);
      const [taken] = await tx.select({ id: tables.users.id }).from(tables.users)
        .where(sql`lower(trim(${tables.users.email})) = ${email}`).limit(1);
      if (taken) throw new AppError(unavailable);

      // Same sign-in policy as adding by email. This is not proof of ownership.
      await tx.update(tables.users).set({
        email, emailVerified: null, email_unverified: false, sessions_valid_after: new Date(),
      }).where(eq(tables.users.id, id));
      await tx.delete(tables.memberInvites).where(and(
        eq(tables.memberInvites.user_id, id), isNull(tables.memberInvites.used_at),
      ));
      for (const trip_id of tripIds) {
        // Avoid storing real or placeholder addresses in long-lived trip history.
        await recordChanges(tx, actor, {
          trip_id, entity_type: "member", entity_id: id, entity_label: member.name || "Member",
        }, [{ field: "email" }]);
      }
      return { id, email };
    });
  } catch (err) {
    // Another writer can claim the address after the check. The unique index
    // settles the race, and the transaction rolls back any other writes.
    const dbError = err instanceof Error ? err.cause ?? err : err;
    if (dbError && typeof dbError === "object" && "code" in dbError && dbError.code === "23505") {
      throw new AppError(unavailable);
    }
    throw err;
  }
}
