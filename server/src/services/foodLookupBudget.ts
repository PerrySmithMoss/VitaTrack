import { Prisma } from "../generated/prisma/client";
import prisma from "../lib/prisma";

const accountBudget = { intervalSeconds: 10, burst: 12 };
const providerBudget = { intervalSeconds: 4, burst: 20 };
const providerKey = "usda";
const providerExhausted = new Error("FoodData Central request budget exhausted");

const accountKey = (userId: string) => `account:${userId}`;

// Both reservation paths lock the same user before inserting an account budget.
// ON CONFLICT ("key") alone can't arbitrate concurrent inserts on the unique "userId".
export async function reserveFoodLookupRenewal(userId: string): Promise<number | null | "invalid"> {
  const { intervalSeconds, burst } = accountBudget;
  // Renewal has its own clock so provider failures cannot refund the session work.
  const [decision] = await prisma.$queryRaw<{ admitted: boolean }[]>`
    WITH active_session AS (
      SELECT u."id" AS "userId" FROM "User" u
      WHERE u."id" = ${userId} AND EXISTS (
        SELECT 1 FROM "Session" s WHERE s."userId" = u."id" AND s."valid"
      )
      FOR NO KEY UPDATE OF u
    ), reserved AS (
      INSERT INTO "FoodLookupBudget" ("key", "userId", "nextSlotAt", "renewalNextSlotAt")
      SELECT ${accountKey(userId)}, "userId", statement_timestamp(),
             statement_timestamp() + ${intervalSeconds}::integer * INTERVAL '1 second'
      FROM active_session
      ON CONFLICT ("key") DO UPDATE
        SET "renewalNextSlotAt" = GREATEST(
                                  COALESCE("FoodLookupBudget"."renewalNextSlotAt", statement_timestamp()),
                                  statement_timestamp()
                                ) + ${intervalSeconds}::integer * INTERVAL '1 second'
        WHERE "FoodLookupBudget"."renewalNextSlotAt" IS NULL
           OR "FoodLookupBudget"."renewalNextSlotAt" <= statement_timestamp()
                + ${(burst - 1) * intervalSeconds}::integer * INTERVAL '1 second'
      RETURNING "userId"
    )
    SELECT reserved."userId" IS NOT NULL AS admitted
    FROM active_session LEFT JOIN reserved USING ("userId")
  `;
  if (!decision) return "invalid";
  return decision.admitted ? null : intervalSeconds;
}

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
    WHERE ${userId}::text IS NULL OR EXISTS (
      SELECT 1 FROM "User" WHERE "id" = ${userId}::text FOR NO KEY UPDATE
    )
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
      if (!await reserveSlot(db, accountKey(userId), userId, accountBudget)) {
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
