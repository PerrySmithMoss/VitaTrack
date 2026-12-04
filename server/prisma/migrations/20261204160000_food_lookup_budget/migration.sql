CREATE TABLE "FoodLookupBudget" (
    "key" TEXT NOT NULL,
    "userId" TEXT,
    "nextSlotAt" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "FoodLookupBudget_pkey" PRIMARY KEY ("key")
);

CREATE UNIQUE INDEX "FoodLookupBudget_userId_key" ON "FoodLookupBudget"("userId");

ALTER TABLE "FoodLookupBudget" ADD CONSTRAINT "FoodLookupBudget_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
