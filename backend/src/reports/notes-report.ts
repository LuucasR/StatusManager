import type { NoteDepartment, NoteTag } from "@prisma/client";
import { PAGE, REPORT_COLORS, createReportChrome, formatDate } from "./report-layout";

export type ReportNote = {
  id: number;
  text: string;
  tag: NoteTag;
  department: NoteDepartment | null;
  createdByName: string;
  createdAt: Date;
  doneAt: Date | null;
  doneByName: string | null;
};

type NotesReportOptions = {
  title: string;
  subtitle: string;
  /** What the list was cut down to, under "FILTERS". */
  filterLabel: string;
  /** In the order the page showed them; grouped by tag here. */
  rows: ReportNote[];
  generatedAt?: Date;
};

/** Same order and hues as the GDD page's boxes. */
export const NOTE_TAG_META: Record<NoteTag, { label: string; color: string; pale: string }> = {
  BUG: { label: "Bugs", color: "#C62828", pale: "#FDECEC" },
  SUGGESTION: { label: "Suggestions", color: "#0277BD", pale: "#E6F2FA" },
  IDEA: { label: "Ideas", color: "#2E7D32", pale: "#EAF5EA" },
  QUESTION: { label: "Questions", color: "#B26A00", pale: "#FFF4E0" },
};

/** In the order the page offers them. */
export const NOTE_DEPARTMENTS = [
  "PROGRAMMING",
  "GAME_DESIGN",
  "LEVEL_DESIGN",
  "ART",
  "MODELING",
  "ANIMATION",
  "VFX",
  "UI_UX",
  "AUDIO",
  "NARRATIVE",
  "QA",
  "PRODUCTION",
  "MARKETING",
] as const satisfies readonly NoteDepartment[];

export const DEPARTMENT_LABEL: Record<NoteDepartment, string> = {
  PROGRAMMING: "Programming",
  GAME_DESIGN: "Game design",
  LEVEL_DESIGN: "Level design",
  ART: "Art",
  MODELING: "3D modeling",
  ANIMATION: "Animation",
  VFX: "VFX",
  UI_UX: "UI / UX",
  AUDIO: "Audio",
  NARRATIVE: "Narrative",
  QA: "QA",
  PRODUCTION: "Production",
  MARKETING: "Marketing",
};

const TAG_ORDER: NoteTag[] = ["BUG", "SUGGESTION", "IDEA", "QUESTION"];
const COLORS = REPORT_COLORS;

/**
 * The shared notes of a project as the GDD page had them filtered: one section
 * per tag, each note with a tick box, its text in full and who wrote / ticked it.
 * Rows grow with the text, so a long note is never cut.
 */
export function renderNotesReport(doc: any, options: NotesReportOptions) {
  const generatedAt = options.generatedAt ?? new Date();
  const { margin, contentWidth } = PAGE;

  const done = options.rows.filter((row) => row.doneAt).length;

  const chrome = createReportChrome(doc, {
    title: options.title,
    subtitle: options.subtitle,
    periodLabel: options.filterLabel,
    periodHeading: "FILTERS",
    footerLabel: "Heroic Manager - Team notes",
    continuationTitle: "Team notes continued",
    generatedAt,
  });

  chrome.drawCover();
  chrome.drawKpiCards([
    { label: "NOTES", value: String(options.rows.length) },
    { label: "OPEN", value: String(options.rows.length - done), highlight: true },
    { label: "DONE", value: String(done) },
  ]);

  if (options.rows.length === 0) {
    chrome.drawEmptyState("No notes match the selected filters.");
    chrome.drawFooter();
    doc.end();
    return;
  }

  const textX = margin + 26;
  const textWidth = contentWidth - 36;

  for (const tag of TAG_ORDER) {
    const rows = options.rows.filter((row) => row.tag === tag);
    if (rows.length === 0) continue;
    const meta = NOTE_TAG_META[tag];
    const open = rows.filter((row) => !row.doneAt).length;

    const drawGroupHeader = () => {
      doc.roundedRect(margin, chrome.y, contentWidth, 26, 5).fill(meta.pale);
      doc.roundedRect(margin, chrome.y, 4, 26, 2).fill(meta.color);
      doc.fillColor(meta.color).font("Helvetica-Bold").fontSize(10);
      doc.text(meta.label.toUpperCase(), margin + 14, chrome.y + 8, { width: 200, characterSpacing: 0.6 });
      doc.fillColor(COLORS.muted).font("Helvetica").fontSize(8);
      doc.text(`${open} open · ${rows.length - open} done`, margin + contentWidth - 210, chrome.y + 9, {
        width: 200,
        align: "right",
      });
      chrome.y += 32;
    };

    // Keep the header with at least its first note.
    chrome.ensureRoom(80, () => {});
    chrome.y += 6;
    drawGroupHeader();

    rows.forEach((row, index) => {
      doc.font("Helvetica").fontSize(9);
      const textHeight = doc.heightOfString(row.text, { width: textWidth });
      const rowHeight = textHeight + 28;
      chrome.ensureRoom(rowHeight, drawGroupHeader);

      if (index % 2 === 1) doc.rect(margin, chrome.y - 2, contentWidth, rowHeight).fill("#FAFAFD");

      // Tick box.
      doc.roundedRect(margin + 8, chrome.y + 2, 10, 10, 2).lineWidth(0.9).stroke(row.doneAt ? meta.color : COLORS.muted);
      if (row.doneAt) {
        doc
          .moveTo(margin + 10, chrome.y + 7)
          .lineTo(margin + 12.5, chrome.y + 9.5)
          .lineTo(margin + 16.5, chrome.y + 4)
          .lineWidth(1.3)
          .stroke(meta.color);
      }

      doc.fillColor(row.doneAt ? COLORS.muted : COLORS.ink).font("Helvetica").fontSize(9);
      doc.text(row.text, textX, chrome.y + 1, { width: textWidth });

      let byline = `${row.createdByName} · ${formatDate(row.createdAt)}`;
      if (row.doneAt) byline += `   ·   done by ${row.doneByName ?? "-"} · ${formatDate(row.doneAt)}`;
      const bylineY = chrome.y + textHeight + 5;
      if (row.department) {
        doc.fillColor(meta.color).font("Helvetica-Bold").fontSize(7);
        doc.text(`${DEPARTMENT_LABEL[row.department].toUpperCase()}   `, textX, bylineY, {
          width: textWidth,
          continued: true,
          characterSpacing: 0.4,
        });
        doc.fillColor(COLORS.muted).font("Helvetica").text(byline, { characterSpacing: 0 });
      } else {
        doc.fillColor(COLORS.muted).font("Helvetica").fontSize(7);
        doc.text(byline, textX, bylineY, { width: textWidth });
      }

      chrome.y += rowHeight;
      doc
        .moveTo(margin, chrome.y - 2)
        .lineTo(margin + contentWidth, chrome.y - 2)
        .lineWidth(0.5)
        .stroke(COLORS.line);
    });

    chrome.y += 8;
  }

  chrome.drawFooter();
  doc.end();
}
