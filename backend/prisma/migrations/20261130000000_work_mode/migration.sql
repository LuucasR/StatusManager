-- How someone works, next to what they may do (their role). Everybody already
-- on the team follows the fixed working hours, hence the default.

-- CreateEnum
CREATE TYPE "WorkMode" AS ENUM ('FIXED', 'FREELANCE');

-- AlterTable
ALTER TABLE "Employee" ADD COLUMN "workMode" "WorkMode" NOT NULL DEFAULT 'FIXED',
ADD COLUMN "sessionEndsAt" TIMESTAMP(3);
