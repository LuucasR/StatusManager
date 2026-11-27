-- A project's shared notes: bugs, suggestions, ideas and questions anyone can
-- add to the GDD and tick off once they are dealt with.

-- CreateEnum
CREATE TYPE "NoteTag" AS ENUM ('BUG', 'SUGGESTION', 'IDEA', 'QUESTION');

-- CreateTable
CREATE TABLE "ProjectNote" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "tag" "NoteTag" NOT NULL,
    "createdById" INTEGER,
    "createdByName" TEXT NOT NULL,
    "doneAt" TIMESTAMP(3),
    "doneById" INTEGER,
    "doneByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectNote_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProjectNote_projectId_createdAt_idx" ON "ProjectNote"("projectId", "createdAt");

-- AddForeignKey
ALTER TABLE "ProjectNote" ADD CONSTRAINT "ProjectNote_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectNote" ADD CONSTRAINT "ProjectNote_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectNote" ADD CONSTRAINT "ProjectNote_doneById_fkey" FOREIGN KEY ("doneById") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;
