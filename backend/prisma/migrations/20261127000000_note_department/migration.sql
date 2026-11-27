-- A note's sub-category: the studio department it concerns (programming, level
-- design, marketing...). Optional, so the notes written before stay as they are.

-- CreateEnum
CREATE TYPE "NoteDepartment" AS ENUM ('PROGRAMMING', 'GAME_DESIGN', 'LEVEL_DESIGN', 'ART', 'MODELING', 'ANIMATION', 'VFX', 'UI_UX', 'AUDIO', 'NARRATIVE', 'QA', 'PRODUCTION', 'MARKETING');

-- AlterTable
ALTER TABLE "ProjectNote" ADD COLUMN "department" "NoteDepartment";
