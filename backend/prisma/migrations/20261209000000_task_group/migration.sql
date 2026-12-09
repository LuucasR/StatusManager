-- Optional group a task belongs to ("Day two"). Free text typed in the task form,
-- with the project's existing groups offered as suggestions; the board draws one
-- lane per group. Null = no group. Indexed with the project because the board
-- and the form's suggestions always read it per project.

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "groupName" TEXT;

-- CreateIndex
CREATE INDEX "Task_projectId_groupName_idx" ON "Task"("projectId", "groupName");
