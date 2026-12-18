import assert from "node:assert/strict";
import test from "node:test";

process.env.PGLITE_DIR = "memory://";
process.env.ADMIN_EMAILS = "admin@example.org,reserved@example.org,protected-admin@example.org";
delete process.env.DATABASE_URL;

const { db, dbReady, tables: t } = await import("../src/db");
const { eq } = await import("drizzle-orm");
const { changeMemberEmail } = await import("../src/lib/member-email");
const { createInvite, inspectInvite, redeemInvite, googleMaySignIn } = await import("../src/lib/invites");
const { getTripsWithMembers, getAuditForTrip } = await import("../src/lib/queries");
await dbReady();

const owner = { id: "owner", email: "owner@example.org", name: "Owner" };
const admin = { id: "admin", email: "admin@example.org" };
await db.insert(t.users).values([
  owner, admin,
  { id: "editor", email: "editor@example.org" },
  { id: "viewer", email: "viewer@example.org" },
  { id: "empty", email: "Empty@example.org" },
]);
const [first, second, other] = await db.insert(t.trips).values(
  ["First", "Second", "Private"].map((name) => ({ name, start_date: "2026-02-14", end_date: "2026-02-21" })),
).returning();
await db.insert(t.tripMembers).values([
  { trip_id: first.id, user_id: owner.id, role: "owner" },
  { trip_id: second.id, user_id: owner.id, role: "owner" },
  { trip_id: other.id, user_id: admin.id, role: "owner" },
  { trip_id: first.id, user_id: "editor", role: "editor" },
  { trip_id: first.id, user_id: "viewer", role: "viewer" },
  { trip_id: first.id, user_id: admin.id, role: "viewer" },
]);

async function add(id: string, trips = [first], email = id + "@example.org") {
  await db.insert(t.users).values({ id, email, name: id });
  await db.insert(t.tripMembers).values(trips.map(({ id: trip_id }) => ({ trip_id, user_id: id })));
  return {
    trip_id: first.id, user_id: id, expected_email: email, expected_trip_ids: trips.map((trip) => trip.id),
    email: id + ".new@example.org",
  };
}
const user = async (id: string) => (await db.select().from(t.users).where(eq(t.users.id, id)))[0];
const roster = async (id: string) => (await getTripsWithMembers(owner.id, { forSettings: true }))
  .find((trip) => trip.id === first.id)!.members.find((m) => m.id === id)!;

test("direct correction retains the same member and history across all owned trips", async () => {
  const input = await add("friend", [first, second]);
  const { user_id, trip_id } = input;
  const { token } = await createInvite(owner, second.id, user_id);
  const [expense] = await db.insert(t.expenses).values({
    trip_id, title: "Lunch", amount: 100, currency: "HKD", date: "2026-02-15", paid_by: user_id,
  }).returning();
  await db.insert(t.expenseSplits).values({ expense_id: expense.id, user_id });
  await db.insert(t.settlements).values({
    trip_id, from_user: owner.id, to_user: user_id, amount: 50, currency: "HKD",
  });
  await db.insert(t.todos).values({ id: "task", trip_id, title: "Pack", assignee_id: user_id });
  const snapshot = () => Promise.all([t.tripMembers, t.expenses, t.expenseSplits, t.settlements, t.todos]
    .map((table) => db.select().from(table)));
  const before = await snapshot();
  const entry = await roster(user_id);
  assert.deepEqual(new Set(entry.email_trips?.map((trip) => trip.id)), new Set(input.expected_trip_ids));
  assert.ok(!("password_hash" in entry));
  assert.deepEqual(await changeMemberEmail(owner, { ...input, email: "  FRIEND.new@Example.org " }),
    { id: user_id, email: input.email });
  assert.deepEqual(await snapshot(), before);
  const updated = await user(user_id);
  assert.equal(updated.emailVerified, null);
  assert.equal(updated.email_unverified, false);
  assert.ok(updated.sessions_valid_after);
  assert.equal((await inspectInvite(token)).state, "invalid");
  await assert.rejects(redeemInvite(token, { email: "other@example.org", verified: true }), /expired or was already used/);
  assert.equal(await googleMaySignIn(input.expected_email, "old"), false);
  assert.equal(await googleMaySignIn(input.email, "new"), true);
  for (const trip of [first, second]) {
    const history = await getAuditForTrip(owner.id, trip.id);
    const entries = history.entries.filter((e) => e.entity_type === "member" && e.entity_id === user_id);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].by.id, owner.id);
    assert.equal(entries[0].field, "email");
    assert.equal(entries[0].old_value, null);
    assert.equal(entries[0].new_value, null);
  }
  assert.equal((await getAuditForTrip("viewer", first.id)).entries.length, 0);
});

test("only a current owner of every affected trip can correct a member", async () => {
  const input = await add("local");
  for (const actor of [{ id: "viewer" }, { id: "editor" }, { id: "outsider" }, admin]) {
    await assert.rejects(changeMemberEmail(actor, input), /Only this trip's owners/);
  }
  await assert.rejects(changeMemberEmail(owner, { ...input, trip_id: second.id }), /not on this trip/);
  await assert.rejects(changeMemberEmail(owner, { ...input, user_id: owner.id }), /already sign in/);
  const shared = await add("shared", [first, other]);
  await assert.rejects(changeMemberEmail(owner, shared), /trip you don't own/);
  assert.equal((await roster(shared.user_id)).email_trips, null);
  assert.equal((await user(shared.user_id)).email, shared.expected_email);
});

test("active and historically protected credentials, admin addresses and used identities stay off limits", async () => {
  const input = await add("protected");
  for (const fields of [
    { password_hash: "set" }, { emailVerified: new Date() }, { email_unverified: true },
    { identity_protected: true },
  ]) {
    await db.update(t.users).set({
      password_hash: null, emailVerified: null, email_unverified: false, identity_protected: false, ...fields,
    }).where(eq(t.users.id, input.user_id));
    await assert.rejects(changeMemberEmail(owner, input), /already sign in/);
    assert.equal((await roster(input.user_id)).email_trips, null);
  }
  await assert.rejects(createInvite(owner, first.id, input.user_id), /already sign in/);
  const linked = await add("linked");
  await db.insert(t.authAccounts).values({
    userId: linked.user_id, provider: "google", providerAccountId: "google-id", type: "oidc",
  });
  await assert.rejects(changeMemberEmail(owner, linked), /already sign in/);
  const reserved = await add("protected-admin");
  await assert.rejects(changeMemberEmail(owner, reserved), /already sign in/);
});

test("invalid, reserved and occupied addresses never merge accounts or spend an invite", async () => {
  const input = await add("unchanged");
  const { token } = await createInvite(owner, first.id, input.user_id);
  for (const email of ["", "oops", "a@no-email.invalid", "a@example.invalid", " RESERVED@EXAMPLE.ORG ",
    "empty@example.org", owner.email, input.expected_email.toUpperCase()]) {
    await assert.rejects(changeMemberEmail(owner, { ...input, email }));
  }
  await assert.rejects(redeemInvite(token, {
    email: "reserved@example.org", verified: false, pinHash: "pin",
  }), /already has an account/);
  assert.equal((await inspectInvite(token)).state, "ok");
  assert.equal((await user(input.user_id)).email, input.expected_email);
  assert.equal((await user("empty")).email, "Empty@example.org");
  assert.equal((await db.select().from(t.auditLog).where(eq(t.auditLog.entity_id, input.user_id))).length, 0);
});

test("stale confirmations fail and repeat corrections stop as soon as Google claims the member", async () => {
  const input = await add("nameonly", [first], "friend-123@no-email.invalid");
  await db.insert(t.tripMembers).values({ trip_id: second.id, user_id: input.user_id });
  await assert.rejects(changeMemberEmail(owner, input), /details changed/);
  input.expected_trip_ids.push(second.id);
  await changeMemberEmail(owner, input);
  await assert.rejects(changeMemberEmail(owner, { ...input, email: "new@example.org" }), /details changed/);
  const again = { ...input, expected_email: input.email, email: "final@example.org" };
  await changeMemberEmail(owner, again);
  assert.equal(await googleMaySignIn(input.email, "old", { claim: true }), false);
  assert.equal(await googleMaySignIn(again.email, "real", { claim: true }), true);
  await assert.rejects(changeMemberEmail(owner, { ...input, expected_email: again.email }), /already sign in/);
  assert.equal((await user(input.user_id)).email, again.email);
});

test("only one of two concurrent edits can win, and a PIN claim closes the correction path", async () => {
  const input = await add("racing");
  const results = await Promise.allSettled([
    changeMemberEmail(owner, input),
    changeMemberEmail(owner, { ...input, email: "alternate@example.org" }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const entries = await db.select().from(t.auditLog).where(eq(t.auditLog.entity_id, input.user_id));
  assert.equal(entries.length, 1);
  const { token } = await createInvite(owner, first.id, input.user_id);
  const email = "claimed@example.org";
  await redeemInvite(token, { email, verified: false, pinHash: "pin" });
  await db.update(t.users).set({ password_hash: null, email_unverified: false }).where(eq(t.users.id, input.user_id));
  await assert.rejects(changeMemberEmail(owner, { ...input, expected_email: email }), /already sign in/);
});
