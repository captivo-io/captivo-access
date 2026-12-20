"use client";

import { ConsoleStatus } from "@/components/console-status";
import { ACCESS_DOCS_URL } from "@/lib/docs-url";

/**
 * An unexpected exception on a page of a person's own access (My access,
 * requests, history, preferences), in the console's own shell. The error
 * itself is never shown (Next.js keeps it in the server log; the browser only
 * gets its digest).
 */
export default function OwnAccessError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <ConsoleStatus
      title="Something went wrong"
      text="This page could not be loaded; try again, and if it keeps happening, tell your administrator."
      homeHref="/access"
      homeLabel="Back to My access"
      docsUrl={ACCESS_DOCS_URL}
      onRetry={reset}
    />
  );
}
