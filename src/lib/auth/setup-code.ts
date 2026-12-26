import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The set-up code: what the first administrator types at /setup. The page is on
 * the internet from the moment the server is, so without it whoever finds a new
 * installation first owns it. Made from SESSION_SECRET, so only someone who can
 * read the server knows it, and it needs no storage. deploy/setup.sh prints it
 * the same way; the manager also writes it to its log when /setup is opened.
 */
export function setupCode(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET is required");
  const hex = createHmac("sha256", secret).update("captivo-access-setup").digest("hex").slice(0, 12);
  return hex.match(/.{4}/g)!.join("-");
}

export function setupCodeMatches(given: unknown): boolean {
  if (typeof given !== "string") return false;
  const got = Buffer.from(given.toLowerCase().replace(/[^0-9a-f]/g, ""));
  const want = Buffer.from(setupCode().replace(/-/g, ""));
  return got.length === want.length && timingSafeEqual(got, want);
}

let said = false;

/** Tells whoever runs the server where the code is, once per process. */
export function logSetupCode(): void {
  if (said) return;
  said = true;
  console.log(`[setup] no account yet. Set-up code for the first administrator: ${setupCode()}`);
}
