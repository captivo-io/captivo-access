/**
 * The one muted line at the foot of every console page (tenant console, a
 * person's own access, the platform console) and of the sign-in screens:
 * "© {year} Captivo Technologies Ltd · Privacy · Terms". The console is
 * English only, so the English pages; self-hosted installs keep the same
 * links (they are public pages). The year is the one at render time.
 * Hookless, so it renders in server and client trees alike.
 */
export const PRIVACY_URL = "https://captivo.io/en/privacy";
export const TERMS_URL = "https://captivo.io/en/terms";
export const COMPANY_NAME = "Captivo Technologies Ltd";

export function ConsoleFooter({ className = "console-foot" }: { className?: string }) {
  return (
    <footer className={className}>
      {/* The year can differ between server and browser only across midnight on 31 December. */}
      <span suppressHydrationWarning>© {new Date().getFullYear()} {COMPANY_NAME}</span>
      <span aria-hidden="true">·</span>
      <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">Privacy</a>
      <span aria-hidden="true">·</span>
      <a href={TERMS_URL} target="_blank" rel="noopener noreferrer">Terms</a>
    </footer>
  );
}
