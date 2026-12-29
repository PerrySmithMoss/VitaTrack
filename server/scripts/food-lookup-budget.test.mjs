import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const database = new URL(process.env.DATABASE_URL);
assert.equal(database.protocol, "postgresql:");
assert.equal(database.host, "127.0.0.1:55432");
assert.equal(database.username, "fixture");
assert.equal(database.pathname, "/fixture");

const { default: { default: prisma } } = await import("../dist/lib/prisma.js");
const { reserveFoodLookup, reserveFoodLookupRenewal } = await import("../dist/services/foodLookupBudget.js");

test("FoodData Central request budgets", async (t) => {
  const users = await Promise.all(
    ["first", "second"].map((username) => prisma.user.create({
      data: { username, email: `${randomUUID()}@example.invalid` },
    })),
  );
  const [first, second] = users;
  await prisma.session.createMany({
    data: users.map(({ id }) => ({ userId: id, userAgent: "renewal budget fixture" })),
  });
  const keys = ["usda", ...users.map(({ id }) => `account:${id}`)];
  const reset = () => prisma.foodLookupBudget.deleteMany({ where: { key: { in: keys } } });
  t.after(async () => {
    await reset();
    await prisma.user.deleteMany({ where: { id: { in: users.map(({ id }) => id) } } });
    await prisma.$disconnect();
  });

  await t.test("concurrent requests share an account budget and another account has its own burst", async () => {
    await reset();
    const results = await Promise.all(Array.from({ length: 15 }, () => reserveFoodLookup(first.id)));
    assert.equal(results.filter((result) => result === null).length, 12);
    assert.equal(results.filter((result) => result === 10).length, 3);
    assert.equal(await reserveFoodLookup(second.id), null);
  });

  await t.test("the provider cap is shared across accounts and a rejected request keeps its account slot", async () => {
    await reset();
    const results = await Promise.all(
      users.flatMap(({ id }) => Array.from({ length: 12 }, () => reserveFoodLookup(id))),
    );
    assert.equal(results.filter((result) => result === null).length, 20);
    assert.equal(results.filter((result) => result === 4).length, 4);

    await prisma.foodLookupBudget.update({
      where: { key: "usda" },
      data: { nextSlotAt: new Date() },
    });
    const deniedIndex = results.findIndex((result) => result === 4);
    assert.equal(await reserveFoodLookup(users[Math.floor(deniedIndex / 12)].id), null);
  });

  await t.test("renewal has an atomic account budget independent of food and provider reservations", async () => {
    await reset();
    const decisions = await Promise.all(Array.from({ length: 15 }, () => reserveFoodLookupRenewal(first.id)));
    assert.equal(decisions.filter((decision) => decision === null).length, 12);
    assert.equal(decisions.filter((decision) => decision === 10).length, 3);
    assert.equal(await reserveFoodLookupRenewal(second.id), null);
    assert.equal(await reserveFoodLookupRenewal("missing-fixture-account"), "invalid");
    assert.equal(await prisma.foodLookupBudget.findUnique({ where: { key: "usda" } }), null);
    assert.equal(await reserveFoodLookup(first.id), null);
    assert.equal(await reserveFoodLookupRenewal(first.id), 10);
  });

  await t.test("concurrent first lookups and renewals share one row with independent bursts", async () => {
    await reset();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => [
        reserveFoodLookup(first.id),
        reserveFoodLookupRenewal(first.id),
      ]).flat(),
    );
    assert.ok(results.every((result) => result === null));
    assert.equal(await reserveFoodLookup(first.id), 10);
    assert.equal(await reserveFoodLookupRenewal(first.id), 10);
  });

  await t.test("renewal initializes an existing account row and refills independently", async () => {
    await reset();
    assert.equal(await reserveFoodLookup(first.id), null);
    const where = { userId: first.id };
    const previous = await prisma.foodLookupBudget.findUniqueOrThrow({ where });
    assert.equal(previous.renewalNextSlotAt, null);
    assert.equal(await reserveFoodLookupRenewal(first.id), null);
    const initialized = await prisma.foodLookupBudget.findUniqueOrThrow({ where });
    assert.ok(initialized.renewalNextSlotAt instanceof Date);
    assert.deepEqual(initialized.nextSlotAt, previous.nextSlotAt);
    await prisma.foodLookupBudget.update({
      where,
      data: { renewalNextSlotAt: new Date(Date.now() - 120_000) },
    });
    const decisions = await Promise.all(Array.from({ length: 12 }, () => reserveFoodLookupRenewal(first.id)));
    assert.ok(decisions.every((decision) => decision === null));
    const current = await prisma.foodLookupBudget.findUniqueOrThrow({ where });
    assert.deepEqual(current.nextSlotAt, previous.nextSlotAt);
  });

  await t.test("revoked sessions cannot spend an account renewal slot", async () => {
    await reset();
    const where = { userId: second.id };
    const accountKey = `account:${second.id}`;
    await prisma.session.update({ where, data: { valid: false } });
    try {
      const decisions = await Promise.all(Array.from({ length: 15 }, () => reserveFoodLookupRenewal(second.id)));
      assert.ok(decisions.every((decision) => decision === "invalid"));
      assert.equal(await prisma.foodLookupBudget.findUnique({ where: { key: accountKey } }), null);
    } finally {
      await prisma.session.update({ where, data: { valid: true } });
    }
    assert.equal(await reserveFoodLookupRenewal(second.id), null);
  });

  await t.test("an existing user without a session cannot create a renewal budget", async () => {
    await reset();
    await prisma.session.delete({ where: { userId: second.id } });
    assert.equal(await reserveFoodLookupRenewal(second.id), "invalid");
    assert.equal(await prisma.foodLookupBudget.findUnique({ where: { userId: second.id } }), null);
  });

  await t.test("an idle account refills", async () => {
    await reset();
    assert.equal(await reserveFoodLookup(first.id), null);
    await prisma.foodLookupBudget.update({
      where: { userId: first.id },
      data: { nextSlotAt: new Date(Date.now() - 60_000) },
    });
    const results = await Promise.all(Array.from({ length: 12 }, () => reserveFoodLookup(first.id)));
    assert.ok(results.every((result) => result === null));
  });
});
