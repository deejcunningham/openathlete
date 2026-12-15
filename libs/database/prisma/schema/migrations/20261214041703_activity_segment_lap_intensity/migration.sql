-- CreateEnum
CREATE TYPE "lap_intensity" AS ENUM ('ACTIVE', 'REST', 'WARMUP', 'COOLDOWN', 'RECOVERY', 'INTERVAL', 'OTHER');

-- AlterTable
ALTER TABLE "activity_segment" ADD COLUMN     "intensity" "lap_intensity",
ADD COLUMN     "workout_step_index" INTEGER;
