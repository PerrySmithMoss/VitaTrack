import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const database = new URL(process.env.DATABASE_URL);
assert.equal(database.protocol, "postgresql:");
assert.equal(database.host, "127.0.0.1:55432");
assert.equal(database.username, "fixture");
assert.equal(database.pathname, "/fixture");

const { default: { default: prisma } } = await import("../dist/lib/prisma.js");
const { reserveFoodLookup } = await import("../dist/services/foodLookupBudget.js");

test("FoodData Central request budgets", async (t) => {
  const users = await Promise.all(
    ["first", "second"].map((username) => prisma.user.create({
      data: { username, email: `${randomUUID()}@example.invalid` },
    })),
  );
  const [first, second] = users;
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
