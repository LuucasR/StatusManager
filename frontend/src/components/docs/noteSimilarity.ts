/**
 * "Is this already written down?" for the shared GDD notes: while somebody
 * types a new note, the notes that say much the same thing.
 *
 * Plain word overlap, no dictionary: accents and case are dropped, short and
 * filler words are ignored, and every word is cut to its first five letters so
 * "gráfico", "graficos" and "gráficas" all count as the same word. Good enough
 * for one project's list, and it runs on every keystroke.
 */

const STOPWORDS = new Set([
  // Spanish
  "que", "los", "las", "una", "uno", "unos", "unas", "por", "con", "para", "del", "mas", "hay", "cuando",
  "como", "esta", "este", "esto", "eso", "esa", "ese", "son", "sin", "pero", "muy", "tiene", "ser", "estar",
  "donde", "sobre", "entre", "desde", "hasta", "tambien", "algo", "todo", "toda", "todos",
  "vez", "veces", "cual", "les", "nos", "sus", "mis", "aca", "alli", "ahi",
  // English
  "the", "and", "for", "with", "that", "this", "when", "are", "not", "but", "has", "have", "was", "you",
  "can", "from", "there", "some", "its", "into", "very",
]);

const STEM = 5;

function stems(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/);
  const out = new Set<string>();
  for (const word of words) {
    if (word.length < 3 || STOPWORDS.has(word)) continue;
    out.add(word.slice(0, STEM));
  }
  return out;
}

/**
 * The notes most like `draft`, best first, at most `limit`. A note counts once
 * it shares most of the draft's words: all of them for a one- or two-word
 * draft, at least two and 40% for a longer one, so in a real sentence a lone
 * common word ("error") does not drag in the whole list.
 */
export function similarNotes<T extends { text: string }>(draft: string, notes: T[], limit = 5): T[] {
  const wanted = stems(draft);
  if (wanted.size === 0) return [];

  const scored: { note: T; score: number }[] = [];
  for (const note of notes) {
    const theirs = stems(note.text);
    let shared = 0;
    for (const stem of wanted) if (theirs.has(stem)) shared++;
    if (!shared) continue;

    const ofDraft = shared / wanted.size;
    const close = wanted.size <= 2 ? shared === wanted.size : shared >= 2 && ofDraft >= 0.4;
    if (!close) continue;
    // Ties go to the note that is mostly about the same thing, not a long one
    // that happens to contain the words.
    scored.push({ note, score: ofDraft + shared / Math.max(theirs.size, 1) / 10 });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.note);
}
