import { randomInt } from "node:crypto";

// No 0/o, 1/l/i: the code may be read aloud or typed.
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** The jump host user name a command carries: 12 characters, about 59 bits. */
export function newSshTicketCode(): string {
  let s = "";
  for (let i = 0; i < 12; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}
