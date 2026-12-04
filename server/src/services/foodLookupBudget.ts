import { Prisma } from "../generated/prisma/client";
import prisma from "../lib/prisma";

const accountBudget = { intervalSeconds: 10, burst: 12 };
const providerBudget = { intervalSeconds: 4, burst: 20 };
const providerKey = "usda";
const providerExhausted = new Error("FoodData Central request budget exhausted");

async function reserveSlot(
  db: Prisma.TransactionClient,
  key: string,
  userId: string | null,
  { intervalSeconds, burst }: typeof accountBudget,
): Promise<boolean> {
  // Advance a shared clock only when the next slot is inside the allowed burst.
  const rows = await db.$queryRaw<{ key: string }[]>`
    INSERT INTO "FoodLookupBudget" ("key", "userId", "nextSlotAt")
    SELECT ${key}, ${userId}::text,
           statement_timestamp() + ${intervalSeconds}::integer * INTERVAL '1 second'
    WHERE ${userId}::text IS NULL OR EXISTS (SELECT 1 FROM "User" WHERE "id" = ${userId}::text)
    ON CONFLICT ("key") DO UPDATE
      SET "nextSlotAt" = GREATEST("FoodLookupBudget"."nextSlotAt", statement_timestamp())
                         + ${intervalSeconds}::integer * INTERVAL '1 second'
      WHERE "FoodLookupBudget"."nextSlotAt" <= statement_timestamp()
            + ${(burst - 1) * intervalSeconds}::integer * INTERVAL '1 second'
    RETURNING "key"
  `;
  return rows.length === 1;
}

export async function reserveFoodLookup(userId: string): Promise<number | null> {
  try {
    return await prisma.$transaction(async (db) => {
      if (!await reserveSlot(db, `account:${userId}`, userId, accountBudget)) {
        return accountBudget.intervalSeconds;
      }
      if (!await reserveSlot(db, providerKey, null, providerBudget)) {
        // Roll back the account debit when the shared provider budget is exhausted.
        throw providerExhausted;
      }
      return null;
    });
  } catch (error) {
    if (error === providerExhausted) return providerBudget.intervalSeconds;
    throw error;
  }
}
