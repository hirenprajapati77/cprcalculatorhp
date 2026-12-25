-- Market Tools next-day BUY triggers (new table; no existing data changed).
CREATE TABLE "WatchTrigger" (
    "id" TEXT NOT NULL,
    "scanDate" TEXT NOT NULL,
    "sessionDate" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "sector" TEXT NOT NULL,
    "triggerPrice" DOUBLE PRECISION NOT NULL,
    "stopPrice" DOUBLE PRECISION NOT NULL,
    "riskPct" DOUBLE PRECISION NOT NULL,
    "stopCapped" BOOLEAN NOT NULL DEFAULT false,
    "buyZoneHigh" DOUBLE PRECISION NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "sawAboveZone" BOOLEAN NOT NULL DEFAULT false,
    "triggeredAt" TIMESTAMP(3),
    "triggerLtp" DOUBLE PRECISION,
    "alertSent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WatchTrigger_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WatchTrigger_scanDate_symbol_key" ON "WatchTrigger"("scanDate", "symbol");
CREATE INDEX "WatchTrigger_sessionDate_status_idx" ON "WatchTrigger"("sessionDate", "status");
