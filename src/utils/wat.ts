/**
 * Human WAT (Africa/Lagos, UTC+1) time formatting — UI v2 and the web app
 * NEVER show raw ISO timestamps to Daniel.
 */

const MONTHS_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function watParts(iso: string | Date): { mo: number; d: number; h: number; mi: number } {
  const ms = typeof iso === "string" ? Date.parse(iso) : iso.getTime();
  const wat = new Date(ms + 3600e3); // shift to UTC+1, read UTC getters
  return {
    mo: wat.getUTCMonth(),
    d: wat.getUTCDate(),
    h: wat.getUTCHours(),
    mi: wat.getUTCMinutes(),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "Dec 9, 13:00 WAT" */
export function formatHumanWat(iso: string | Date): string {
  const p = watParts(iso);
  return `${MONTHS_SHORT[p.mo]} ${p.d}, ${pad(p.h)}:${pad(p.mi)} WAT`;
}

/** "23:52 WAT" — compact same-day clock time. */
export function formatHumanWatTime(iso: string | Date): string {
  const p = watParts(iso);
  return `${pad(p.h)}:${pad(p.mi)} WAT`;
}

/** Smart pick: clock-only when the date is today in WAT, else date+time. */
export function formatHumanWatSmart(iso: string | Date, now = new Date()): string {
  const a = watParts(iso);
  const b = watParts(now);
  if (a.mo === b.mo && a.d === b.d) return formatHumanWatTime(iso);
  return formatHumanWat(iso);
}
