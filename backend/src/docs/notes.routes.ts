import { Router, type Response } from "express";
import PDFDocument from "pdfkit";
import { z } from "zod";
import prisma from "../prisma/client";
import { requireAuth } from "../auth/auth.middleware";
import { canManageTasks } from "../auth/roles";
import { emitNotesChanged } from "../realtime";
import { DEPARTMENT_LABEL, NOTE_DEPARTMENTS, NOTE_TAG_META, renderNotesReport } from "../reports/notes-report";

/**
 * A project's shared notes, on the GDD tab: one list the whole team writes
 * into while playing or reviewing - "graphic glitch in the cave", "the jump
 * feels floaty" - each with a fixed tag. Anyone adds a note and anyone ticks it
 * off as done (or back); editing or deleting it is for its author or a board
 * manager, like a GDD document.
 *
 * The "is this already written down?" check runs in the browser, against the
 * list it already has, so it can answer while the person types.
 */
const router = Router();
router.use(requireAuth);

const NOTE_NOT_FOUND = { code: "NOTE_NOT_FOUND", message: "Note not found" };
const PROJECT_NOT_FOUND = { code: "PROJECT_NOT_FOUND", message: "Project not found" };

const NOTE_SELECT = {
  id: true,
  projectId: true,
  text: true,
  tag: true,
  department: true,
  createdById: true,
  createdByName: true,
  doneAt: true,
  doneByName: true,
  createdAt: true,
  updatedAt: true,
} as const;

const tag = z.enum(["BUG", "SUGGESTION", "IDEA", "QUESTION"]);
const department = z.enum(NOTE_DEPARTMENTS).nullable();
const text = z.string().trim().min(1, "The note needs some text").max(1000, "The note is too long (1,000 characters at most)");

const createSchema = z.object({ text, tag, department: department.optional() });
const updateSchema = z
  .object({
    text: text.optional(),
    tag: tag.optional(),
    department: department.optional(),
    done: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Nothing to change",
  });

function parseId(raw: unknown) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function validationError(res: Response, error: z.ZodError) {
  return res.status(400).json({
    code: "VALIDATION_ERROR",
    message: error.issues[0]?.message ?? "The note could not be validated",
  });
}

async function author(employeeId: number) {
  return prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, select: { id: true, name: true } });
}

router.get("/", async (req, res) => {
  const projectId = parseId(req.query.projectId);
  if (!projectId) return res.status(404).json(PROJECT_NOT_FOUND);

  const notes = await prisma.projectNote.findMany({
    where: { projectId },
    select: NOTE_SELECT,
    orderBy: { createdAt: "desc" },
    take: 5000,
  });
  res.json(notes);
});

/**
 * The list as the GDD page shows it, filters applied, as a PDF. The page sends
 * the ids it is showing rather than the filters, so the PDF is exactly that
 * list (the text search folds accents in the browser); the filters ride along
 * only to say on the cover what the list was cut down to.
 */
const reportSchema = z.object({
  ids: z.array(z.number().int().positive()).max(5000),
  filters: z
    .object({
      query: z.string().max(200).optional(),
      authorIds: z.array(z.number().int().positive()).max(500).optional(),
      tags: z.array(tag).optional(),
      departments: z.array(z.enum([...NOTE_DEPARTMENTS, "NONE"])).optional(),
      status: z.enum(["all", "open", "done"]).optional(),
    })
    .optional(),
});

router.post("/report.pdf", async (req, res) => {
  const projectId = parseId(req.body?.projectId);
  const project = projectId
    ? await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, name: true } })
    : null;
  if (!project) return res.status(404).json(PROJECT_NOT_FOUND);

  const parsed = reportSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error);
  const { ids, filters = {} } = parsed.data;

  const found = await prisma.projectNote.findMany({
    where: { projectId: project.id, id: { in: ids } },
    select: NOTE_SELECT,
  });
  const byId = new Map(found.map((note) => [note.id, note]));
  const rows = ids.flatMap((id) => byId.get(id) ?? []);

  const parts: string[] = [];
  if (filters.status === "open") parts.push("Open only");
  if (filters.status === "done") parts.push("Done only");
  if (filters.tags?.length) parts.push(filters.tags.map((item) => NOTE_TAG_META[item].label).join(", "));
  if (filters.departments?.length) {
    parts.push(filters.departments.map((item) => (item === "NONE" ? "No department" : DEPARTMENT_LABEL[item])).join(", "));
  }
  if (filters.authorIds?.length) {
    const authors = await prisma.employee.findMany({
      where: { id: { in: filters.authorIds } },
      select: { name: true },
      orderBy: { name: "asc" },
    });
    parts.push(`Written by ${authors.map((item) => item.name).join(", ")}`);
  }
  if (filters.query?.trim()) parts.push(`Search "${filters.query.trim()}"`);

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `inline; filename="team-notes-${new Date().toISOString().slice(0, 10)}.pdf"`
  );

  const doc = new PDFDocument({ margin: 0, size: "A4" });
  doc.pipe(res);
  renderNotesReport(doc, {
    title: "Team notes",
    subtitle: project.name,
    filterLabel: parts.length ? parts.join(" - ") : "All notes",
    rows,
  });
});

router.post("/", async (req, res) => {
  const projectId = parseId(req.body?.projectId);
  const project = projectId
    ? await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
    : null;
  if (!project) return res.status(404).json(PROJECT_NOT_FOUND);

  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error);

  const me = await author(req.auth!.employeeId);
  const note = await prisma.projectNote.create({
    data: { ...parsed.data, projectId: project.id, createdById: me.id, createdByName: me.name },
    select: NOTE_SELECT,
  });

  emitNotesChanged({ projectId: project.id });
  res.status(201).json(note);
});

router.patch("/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json(NOTE_NOT_FOUND);

  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error);

  const current = await prisma.projectNote.findUnique({
    where: { id },
    select: { projectId: true, createdById: true, doneAt: true },
  });
  if (!current) return res.status(404).json(NOTE_NOT_FOUND);

  const { done, ...fields } = parsed.data;
  const editing = Object.values(fields).some((field) => field !== undefined);
  if (editing && current.createdById !== req.auth!.employeeId && !canManageTasks(req.auth!.role)) {
    return res
      .status(403)
      .json({ code: "NOTE_EDIT_NOT_ALLOWED", message: "Only the author or a task manager can change this note" });
  }

  let doneFields = {};
  // Ticking an already ticked note keeps who did it first.
  if (done === true && !current.doneAt) {
    const me = await author(req.auth!.employeeId);
    doneFields = { doneAt: new Date(), doneById: me.id, doneByName: me.name };
  } else if (done === false && current.doneAt) {
    doneFields = { doneAt: null, doneById: null, doneByName: null };
  }

  const note = await prisma.projectNote.update({
    where: { id },
    data: { ...fields, ...doneFields },
    select: NOTE_SELECT,
  });

  emitNotesChanged({ projectId: current.projectId });
  res.json(note);
});

router.delete("/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json(NOTE_NOT_FOUND);

  const note = await prisma.projectNote.findUnique({
    where: { id },
    select: { projectId: true, createdById: true },
  });
  if (!note) return res.status(404).json(NOTE_NOT_FOUND);

  if (note.createdById !== req.auth!.employeeId && !canManageTasks(req.auth!.role)) {
    return res
      .status(403)
      .json({ code: "NOTE_DELETE_NOT_ALLOWED", message: "Only the author or a task manager can delete this note" });
  }

  await prisma.projectNote.delete({ where: { id } });
  emitNotesChanged({ projectId: note.projectId });
  res.json({ success: true });
});

export default router;
