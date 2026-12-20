"use client";

import { useEffect, useState } from "react";
import { formatDisplay, type DisplayMode } from "@/lib/time/display";
import { useTimezone } from "./timezone-context";

export type LocalTimeMode = DisplayMode;

// Renders an ISO timestamp in the console format (lib/time/display.ts: en-GB,
// "3 Dec 2026, 10:06 GMT+3") in the configured display timezone (from context),
// or the viewer's own browser timezone when none is set. The initial (SSR /
// first-hydration) value is deterministic -- UTC, labelled as such -- so it is
// identical on server and client (no hydration mismatch); a client-only effect
// then re-formats it in the display zone. The title carries the full value.
export function LocalTime({ iso, mode = "datetime" }: { iso: string; mode?: LocalTimeMode }) {
  const tz = useTimezone();
  const [text, setText] = useState(() => formatDisplay(iso, mode, "UTC"));
  const [title, setTitle] = useState(() => formatDisplay(iso, "full", "UTC"));
  useEffect(() => {
    setText(formatDisplay(iso, mode, tz));
    setTitle(formatDisplay(iso, "full", tz));
  }, [iso, tz, mode]);
  return (
    <time dateTime={iso} title={title}>
      {text}
    </time>
  );
}
