-- AlterTable
ALTER TABLE "event" ADD COLUMN     "hidden" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "event_activity" ADD COLUMN     "merged_into_id" INTEGER,
ADD COLUMN     "merged_session_event_id" INTEGER;

-- CreateIndex
CREATE INDEX "event_athlete_id_hidden_start_date_idx" ON "event"("athlete_id", "hidden", "start_date");

-- AddForeignKey
ALTER TABLE "event_activity" ADD CONSTRAINT "event_activity_merged_into_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "event_activity"("event_activity_id") ON DELETE SET NULL ON UPDATE CASCADE;
