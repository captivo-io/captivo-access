import type { HostActionStatus } from "./telemetry";

/**
 * The words for an update asked from the console, as its connector reports it.
 *
 * Pure so the console and its tests say the same thing. Two things the plain
 * state cannot say on its own:
 * - which image is downloading: an updater from 2.92.2 names each one
 *   ("downloading 2.92.2: kasm-browser (3/4)"); an older one only the version;
 * - that nothing has moved for a long time. An updater stopped mid-download
 *   (container stopped, host restarted before it came back) leaves its last
 *   status behind, and "downloading" would otherwise stay on the page forever.
 */

/** A status unchanged for this long while downloading or applying is called out. */
export const STALL_AFTER_MS = 25 * 60_000;

const STATE_TEXT: Record<string, (v: string, s: HostActionStatus) => string> = {
  waiting_idle: (v) => `Update to ${v} waits until nobody is connected.`,
  preparing: (v, s) => {
    const m = /^downloading \S+: (\S+) \((\d+)\/(\d+)\)$/.exec(s.detail ?? "");
    if (m) return `Updating to ${v}: downloading ${m[1]} (${m[2]} of ${m[3]}).`;
    return s.detail?.startsWith("checking ") ? `Updating to ${v}: checking the release signatures.` : `Updating to ${v}: downloading.`;
  },
  applying: (v) => `Updating to ${v}: replacing the containers and waiting for the new version to connect.`,
  rolling_back: (v, s) => `${v} did not connect; going back to ${s.from || "the previous version"}.`,
  done: (v) => `Updated to ${v} from the console.`,
  rolled_back: (v, s) => `Update to ${v} was rolled back${s.detail ? `: ${s.detail}` : ""}. The connector runs ${s.from || "its previous version"} again.`,
  failed: (v, s) => `Update to ${v} failed${s.detail ? `: ${s.detail}` : ""}.`,
};

export function hasHostActionText(state: string): boolean {
  return state in STATE_TEXT;
}

/** "40 min", "1 h 20 min", "3 h". */
export function sinceText(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/** How long the status has not changed, when that is long enough to say so; otherwise null. */
export function stalledFor(s: HostActionStatus, now: number): number | null {
  if (s.state !== "preparing" && s.state !== "applying") return null;
  const at = s.at ? Date.parse(s.at) : NaN;
  if (!Number.isFinite(at)) return null;
  const quiet = now - at;
  return quiet >= STALL_AFTER_MS ? quiet : null;
}

export function hostActionText(s: HostActionStatus, now: number): string {
  const text = STATE_TEXT[s.state]?.(s.version ?? "", s) ?? "";
  const quiet = stalledFor(s, now);
  if (quiet === null) return text;
  const where = s.state === "preparing"
    ? "Nothing on the host has changed yet, so the connector keeps running its current version."
    : "The previous version is kept until the new one connects.";
  return `${text} No progress for ${sinceText(quiet)}: the updater on the host may have stopped. ${where} On the host, docker logs captivo-updater shows why.`;
}
