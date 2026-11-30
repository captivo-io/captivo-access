// Splitting a recording batch into POST bodies that fit.
//
// The data-plane drops a /__captivo/rec body over 8 MiB, and sendBeacon /
// keepalive fetch refuse anything over 64 KB. A busy page (CyberArk PVWA's
// grids) can emit several MB between two flushes, so one batch is sent as as
// many bodies as it takes, each with its own seq. Each event is serialised
// once; its UTF-8 size decides where a body ends. An event bigger than the
// limit on its own still goes out alone, as one body.

const enc = new TextEncoder();

/** Groups events into JSON array texts ("[e1,e2,...]") of at most limit bytes each. */
export function packEvents(events: unknown[], limit: number): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let size = 2; // "[" and "]"
  for (const e of events) {
    const s = JSON.stringify(e);
    if (s === undefined) continue;
    const n = enc.encode(s).length + 1; // with its comma
    if (cur.length > 0 && size + n > limit) {
      out.push(`[${cur.join(",")}]`);
      cur = [];
      size = 2;
    }
    cur.push(s);
    size += n;
  }
  if (cur.length > 0) out.push(`[${cur.join(",")}]`);
  return out;
}

/** The POST body for one packed piece. */
export function recBody(key: string, seq: number, eventsJson: string): string {
  return `{"recordingKey":${JSON.stringify(key)},"seq":${seq},"events":${eventsJson}}`;
}
