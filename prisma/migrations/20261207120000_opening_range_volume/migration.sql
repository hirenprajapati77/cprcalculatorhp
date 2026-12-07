-- CreateTable
CREATE TABLE "OpeningRangeVolume" (
    "id" SERIAL NOT NULL,
    "symbol" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "volume" BIGINT NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpeningRangeVolume_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OpeningRangeVolume_symbol_date_key" ON "OpeningRangeVolume"("symbol", "date");

-- CreateIndex
CREATE INDEX "OpeningRangeVolume_date_idx" ON "OpeningRangeVolume"("date");
