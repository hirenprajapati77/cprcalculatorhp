-- Day-summary delivery flag so a failed summary is retried (additive).
ALTER TABLE "WatchTrigger" ADD COLUMN "summarySent" BOOLEAN NOT NULL DEFAULT false;
