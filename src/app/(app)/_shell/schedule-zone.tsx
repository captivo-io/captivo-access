"use client";

import { useState } from "react";
import { timeZoneList } from "./timezone-select";
import { useOrgTimezone, useTimezone } from "./timezone-context";

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * The zone a new recurring window's hours are kept in. Recurring hours belong
 * to the workspace, so they default to the organisation's zone; a person's own
 * display override or browser zone is only the fallback when the workspace has
 * none. `kept` is an existing window's zone, which stays unless changed.
 */
export function useScheduleZone(kept?: string | null): [string, (z: string) => void] {
  const org = useOrgTimezone();
  const tz = useTimezone();
  return useState<string>(() => kept || org || tz || browserZone());
}

/** Zone picker for recurring hours; the organisation's zone is listed first. */
export function ScheduleZoneSelect({ value, onChange }: { value: string; onChange: (z: string) => void }) {
  const org = useOrgTimezone();
  const zones = timeZoneList();
  const rest = zones.filter((z) => z !== org && z !== value);
  return (
    <select className="select rq-zone" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Time zone of the hours">
      {org && <option value={org}>{org} (organisation)</option>}
      {value !== org && <option value={value}>{value}</option>}
      {rest.map((z) => <option key={z} value={z}>{z}</option>)}
    </select>
  );
}
