-- Evaluation memo: option quotes on journal rows + signal funnel decisions (additive only).
ALTER TABLE "TradeJournal" ADD COLUMN "entryBid" DOUBLE PRECISION;
ALTER TABLE "TradeJournal" ADD COLUMN "entryAsk" DOUBLE PRECISION;
ALTER TABLE "TradeJournal" ADD COLUMN "entryQuoteAt" TIMESTAMP(3);
ALTER TABLE "TradeJournal" ADD COLUMN "exitBid" DOUBLE PRECISION;
ALTER TABLE "TradeJournal" ADD COLUMN "exitAsk" DOUBLE PRECISION;
ALTER TABLE "TradeJournal" ADD COLUMN "exitQuoteAt" TIMESTAMP(3);

CREATE TABLE "SignalFunnelEvent" (
    "id" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "signalDate" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SignalFunnelEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SignalFunnelEvent_unit_symbol_signalDate_direction_stage_key" ON "SignalFunnelEvent"("unit", "symbol", "signalDate", "direction", "stage");
CREATE INDEX "SignalFunnelEvent_signalDate_idx" ON "SignalFunnelEvent"("signalDate");
