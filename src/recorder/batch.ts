// Splitting a recording batch into POST bodies that fit.
//
// A body's events travel on to the connector in one tunnel frame, which holds
// 1 MiB after base64, so a body carries at most ~512 KiB of events; sendBeacon
// and keepalive fetch refuse anything over 64 KB. A busy page (CyberArk PVWA's
// grids) can emit several MB between two flushes, so one batch is sent as as
// many bodies as it takes, each with its own seq. Each event is serialised
// once; its UTF-8 size decides where a body ends.
//
// One event can be bigger than a body on its own (a full snapshot of a large
// page). Its line is then sent as text pieces, each its own seq: the player
// reads the chunks concatenated, in seq order, and splits lines on "\n", so
// the pieces join back into the one line. Only the last piece ends the line.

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

/** The POST body for one piece of a line too big for a body. */
export function recTextBody(key: string, seq: number, text: string): string {
  return `{"recordingKey":${JSON.stringify(key)},"seq":${seq},"text":${JSON.stringify(text)}}`;
}

/** UTF-8 size of one code point once JSON-escaped inside a string. */
function escapedSize(c: string): number {
  const n = c.codePointAt(0)!;
  if (c === '"' || c === "\\") return 2;
  if (n < 0x20 || (n >= 0xd800 && n <= 0xdfff)) return 6;
  return n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4;
}

/**
 * Cuts text into pieces whose JSON-escaped UTF-8 size is at most limit,
 * never inside a code point.
 */
export function splitText(text: string, limit: number): string[] {
  const out: string[] = [];
  let start = 0;
  let at = 0;
  let size = 0;
  for (const c of text) {
    const n = escapedSize(c);
    if (size > 0 && size + n > limit) {
      out.push(text.slice(start, at));
      start = at;
      size = 0;
    }
    size += n;
    at += c.length;
  }
  if (at > start) out.push(text.slice(start, at));
  return out;
}

/**
 * All the POST bodies for one batch, numbered from seq. A packed part that
 * fits is one events body; a part over the limit (a single huge event) goes
 * as text pieces whose last one ends the line.
 */
export function recBodies(key: string, seq: number, events: unknown[], limit: number): string[] {
  const out: string[] = [];
  for (const part of packEvents(events, limit)) {
    if (enc.encode(part).length <= limit) {
      out.push(recBody(key, seq++, part));
      continue;
    }
    for (const piece of splitText(part + "\n", limit)) out.push(recTextBody(key, seq++, piece));
  }
  return out;
}
