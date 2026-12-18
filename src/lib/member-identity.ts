import { and, eq, inArray } from "drizzle-orm";
import { tables, type Db } from "@/db";
import { isAdmin } from "./authz";
import { AppError } from "./errors";

type Caller = { id: string; email?: string | null };

// The historical flag survives credential removal. Also check live credentials
// for rows created by older app instances while a deploy is rolling out.
export function isUnclaimed(
  member: Pick<typeof tables.users.$inferSelect,
    "email" | "identity_protected" | "email_unverified" | "emailVerified" | "password_hash">,
  hasAccount: boolean,
) {
  return !hasAccount && !member.password_hash && !member.identity_protected &&
    !member.emailVerified && !member.email_unverified && !isAdmin(member);
}

export async function hasLinkedAccount(tx: Db, memberId: string) {
  const [link] = await tx
    .select({ id: tables.authAccounts.userId })
    .from(tables.authAccounts)
    .where(eq(tables.authAccounts.userId, memberId))
    .limit(1);
  return !!link;
}

/**
 * Lock the member before checking credentials, memberships or invitations.
 * FOR UPDATE also serializes new foreign keys to this user. Hold the membership
 * rows through the write so a concurrent role change cannot invalidate the check.
 * Only rename/invite allow a global admin to act outside their own trips.
 */
export async function requireManageableMember(
  tx: Db, caller: Caller, tripId: string, memberId: string, operation: "invite" | "rename" | "email",
) {
  const ownerRequired = operation === "email" || !isAdmin(caller);
  if (ownerRequired) {
    const [owner] = await tx.select({ role: tables.tripMembers.role }).from(tables.tripMembers)
      .where(and(eq(tables.tripMembers.trip_id, tripId), eq(tables.tripMembers.user_id, caller.id)))
      .for("share");
    if (owner?.role !== "owner") throw new AppError("Only this trip's owners can do that");
  }

  const [member] = await tx.select().from(tables.users)
    .where(eq(tables.users.id, memberId)).for("update");
  const memberships = await tx.select({ id: tables.tripMembers.trip_id })
    .from(tables.tripMembers).where(eq(tables.tripMembers.user_id, memberId)).for("share");
  const tripIds = memberships.map((m) => m.id);
  if (!member || !tripIds.includes(tripId)) throw new AppError("They're not on this trip");

  if (ownerRequired && tripIds.length > 1) {
    const owned = await tx.select({ id: tables.tripMembers.trip_id })
      .from(tables.tripMembers)
      .where(and(
        eq(tables.tripMembers.user_id, caller.id),
        eq(tables.tripMembers.role, "owner"),
        inArray(tables.tripMembers.trip_id, tripIds),
      )).for("share");
    if (owned.length !== tripIds.length) {
      throw new AppError("They're also on a trip you don't own, so only an admin can do this");
    }
  }
  if (memberId === caller.id || !isUnclaimed(member, await hasLinkedAccount(tx, memberId))) {
    throw new AppError("They already sign in themselves or their account is protected. Ask an admin for help.");
  }
  return { member, tripIds };
}
