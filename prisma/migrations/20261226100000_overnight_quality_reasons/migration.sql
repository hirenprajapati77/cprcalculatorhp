-- Diagnostic only: why an overnight signal was held below TRADEABLE (comma-separated SignalQualityService reasons).
ALTER TABLE "BtstSignal" ADD COLUMN "qualityReasons" TEXT;
