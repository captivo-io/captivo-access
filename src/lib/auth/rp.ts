export function getRpId(): string {
  return process.env.WEBAUTHN_RP_ID?.trim() || "localhost";
}

/**
 * Whether the console's origin (lib/http/console-origin.ts, the one origin a
 * ceremony is accepted from) can use the RP-ID at all: a configuration check.
 * The RP-ID may be the origin's host exactly, or a registrable suffix of it —
 * e.g. an RP-ID of `access.example.com` is valid for a page served from
 * `manager.access.example.com` (the leading-dot check keeps `evil-access…`
 * from matching `access…`). This mirrors the WebAuthn spec's rule that the
 * RP-ID must be equal to or a registrable-domain suffix of the origin's host.
 */
export function originMatchesRp(origin: string, rpId: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === rpId || host.endsWith(`.${rpId}`);
  } catch {
    return false;
  }
}
