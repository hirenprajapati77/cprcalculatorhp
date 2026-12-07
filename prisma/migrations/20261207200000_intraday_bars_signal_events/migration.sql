-- CreateTable
CREATE TABLE "IntradayBars" (
    "id" SERIAL NOT NULL,
    "symbol" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "resolution" INTEGER NOT NULL,
    "bars" JSONB NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IntradayBars_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SignalEvent" (
    "id" SERIAL NOT NULL,
    "symbol" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "signal" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "minuteOfDay" INTEGER NOT NULL,
    "price" DOUBLE PRECISION NOT NULL,
    "entry" DOUBLE PRECISION,
    "sl" DOUBLE PRECISION,
    "target" DOUBLE PRECISION,
    "score" DOUBLE PRECISION,
    "volumeRatio" DOUBLE PRECISION,
    "rawVolumeRatio" DOUBLE PRECISION,
    "setupType" TEXT,
    "freshness" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignalEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IntradayBars_symbol_date_resolution_key" ON "IntradayBars"("symbol", "date", "resolution");

-- CreateIndex
CREATE INDEX "IntradayBars_date_idx" ON "IntradayBars"("date");

-- CreateIndex
CREATE UNIQUE INDEX "SignalEvent_symbol_date_signal_source_key" ON "SignalEvent"("symbol", "date", "signal", "source");

-- CreateIndex
CREATE INDEX "SignalEvent_date_idx" ON "SignalEvent"("date");
