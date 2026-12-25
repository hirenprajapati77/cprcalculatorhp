-- Durable copy of the NSE F&O stock list (previously Redis-only with a 7-day TTL).
ALTER TABLE "AppSettings" ADD COLUMN "fnoSymbols" TEXT NOT NULL DEFAULT '';
ALTER TABLE "AppSettings" ADD COLUMN "fnoSymbolsUpdatedAt" TIMESTAMP(3);
