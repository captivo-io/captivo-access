"use client";
import { createContext, useContext } from "react";

type Zones = { tz: string | null; orgTz: string | null };
const TimezoneContext = createContext<Zones>({ tz: null, orgTz: null });

// Provides the resolved display timezone (or null → viewer's browser TZ) to client
// date components, and the workspace's own zone (the organisation's, without the
// viewer's personal override) for things that belong to the workspace rather
// than to the viewer: recurring access hours, review deadlines, retention days.
// Fed server-resolved values at each layout root.
export function TimezoneProvider({ tz, orgTz = null, children }: { tz: string | null; orgTz?: string | null; children: React.ReactNode }) {
  return <TimezoneContext.Provider value={{ tz, orgTz }}>{children}</TimezoneContext.Provider>;
}

/** The zone this viewer sees times in: their own override, else the workspace's, else null (browser). */
export function useTimezone(): string | null {
  return useContext(TimezoneContext).tz;
}

/** The workspace's display zone (the organisation's), ignoring personal overrides; null when unset. */
export function useOrgTimezone(): string | null {
  return useContext(TimezoneContext).orgTz;
}
