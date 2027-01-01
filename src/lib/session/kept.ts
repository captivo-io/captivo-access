// A phone's session its user can come back to (dataplane/guaclink.go): the name
// the data plane gave it, kept for this tab so that it is found again even when
// the phone dropped the page meanwhile.
const key = (siteId: string) => `captivo.session.kept.${siteId}`;

export function keptSession(siteId: string): string | null {
  try { return sessionStorage.getItem(key(siteId)); } catch { return null; }
}
export function keepSession(siteId: string, id: string): void {
  try { sessionStorage.setItem(key(siteId), id); } catch { /* storage unavailable: it lasts as long as the page */ }
}
export function dropSession(siteId: string): void {
  try { sessionStorage.removeItem(key(siteId)); } catch { /* storage unavailable */ }
}

/** The data plane waits three minutes; what lies between is the phone noticing. */
export const GIVE_UP_MS = 3.5 * 60_000;
/** Pause before the n-th try to come back: at once, then every two seconds. */
export const retryDelay = (n: number): number => (n === 0 ? 150 : 2000);

/**
 * The name a phone's isolated browser is kept under (dataplane/kasmkeep.go):
 * chosen here, since the browser is reached through KasmVNC's own page.
 */
export function keptBrowser(siteId: string): string {
  const has = keptSession(`browser.${siteId}`);
  if (has) return has;
  const name = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  keepSession(`browser.${siteId}`, name);
  return name;
}
/** How often a phone's page says that it is there; the data plane counts 90 seconds of silence as away. */
export const HERE_EVERY_MS = 20_000;
/**
 * Says that this page is there. A phone that went to sleep can leave the
 * connection open, and only this tells the data plane that nobody is looking.
 */
export function sayHere(siteId: string): void {
  const name = keptSession(`browser.${siteId}`);
  if (!name) return;
  void fetch(`/kasm-tunnel/here?site=${encodeURIComponent(siteId)}&keep=${name}`, { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => {});
}
export function dropBrowser(siteId: string): void {
  const name = keptSession(`browser.${siteId}`);
  if (!name) return;
  dropSession(`browser.${siteId}`);
  void fetch(`/kasm-tunnel/leave?site=${encodeURIComponent(siteId)}&keep=${name}`, { method: "POST", keepalive: true, signal: AbortSignal.timeout(10_000) }).catch(() => {});
}
