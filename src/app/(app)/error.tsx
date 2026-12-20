"use client";

import { ConsoleStatus } from "@/components/console-status";
import { ACCESS_DOCS_URL } from "@/lib/docs-url";

/**
 * An unexpected exception while rendering a console page, in the console's own
 * shell. The error itself is never shown (Next.js keeps it in the server log;
 * the browser only gets its digest).
 */
export default function ConsoleError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <ConsoleStatus
      title="Something went wrong"
      text="This page could not be loaded; try again, and if it keeps happening, tell your administrator."
      homeHref="/"
      homeLabel="Back to the console"
      docsUrl={ACCESS_DOCS_URL}
      onRetry={reset}
    />
  );
}
