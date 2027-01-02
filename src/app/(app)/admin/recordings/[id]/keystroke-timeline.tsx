// The typed-input stream of a recording, as /api/admin/recordings/:id/keyevents
// returns it: gateway (SSH commands, RDP/VNC text), web app (field values) and
// isolated browser. The player page lists it with the session's other events.
export type KeystrokeEvent = {
  atMs: number; kind: string; text: string; masked: boolean;
  ran?: boolean; // as the shell ran it: from the history, a completion, a search or a paste
  // A database statement (kind "query").
  ms?: number; rows?: number; error?: string; code?: string; db?: string;
};

export const RAN_HINT = "Read from the terminal when it ran: it came from the history, a completion, a search or a paste, not letter by letter.";

export function fmtMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}
