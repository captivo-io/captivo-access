/**
 * The page between a finished sign-in and the Captivo Admin app: it says whose
 * account and which workspace, and nothing is handed to the app until the
 * person says so. Without it, any page or app that opens the sign-in address
 * could walk a signed-in browser's session into an app unasked.
 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Its form answers with a redirect to the app, which browsers check against form-action. */
export const CONFIRM_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' captivo:; base-uri 'none'; frame-ancestors 'none'";

export function confirmPage(o: { email: string; workspace: string }): string {
  const button = "display:block;width:100%;font:inherit;font-weight:600;padding:.8rem 1rem;border-radius:.6rem;margin:0 0 .6rem;cursor:pointer;";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Sign in to the app · Captivo Access</title></head>
<body style="font-family:system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1.25rem;line-height:1.5">
<h1 style="font-size:1.35rem;margin:0 0 .5rem">Sign in to the Captivo Admin app?</h1>
<p style="margin:0 0 1rem">The app on this device will be signed in as:</p>
<p style="margin:0 0 1.25rem;overflow-wrap:anywhere"><strong>${esc(o.email)}</strong><br>${esc(o.workspace)}</p>
<form method="post" action="/api/mobile/auth/finish">
<button type="submit" name="answer" value="yes" style="${button}background:#0a766b;color:#fff;border:0">Sign in to the app</button>
<button type="submit" name="answer" value="no" style="${button}background:transparent;color:inherit;border:1px solid #8886">Cancel</button>
</form>
<p style="font-size:.9rem;opacity:.8">Did not open the app yourself? Choose Cancel.</p>
</body></html>`;
}
