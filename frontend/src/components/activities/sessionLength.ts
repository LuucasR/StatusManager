/**
 * The lengths a freelancer can pick for a work session, in minutes, or to keep
 * on for once one ends. The backend accepts 15 min to 24 h.
 */
export const SESSION_MINUTES = [30, 60, 90, 120, 180, 240, 360, 480] as const;

/** "" in a Select stands for "no set end" (null on the wire). */
export const OPEN_SESSION = "";

/** "45 min", "2 h", "1 h 30 min". Units are the same in both languages. */
export function formatSessionLength(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  if (rest === 0) return `${hours} h`;
  return `${hours} h ${rest} min`;
}
