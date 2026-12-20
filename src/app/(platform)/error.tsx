"use client";

import { ConsoleStatus } from "@/components/console-status";
import { PLATFORM_DOCS_URL } from "@/lib/docs-url";

/**
 * An unexpected exception on a platform console page, inside the platform
 * console's shell. The error itself is never shown (Next.js keeps it in the
 * server log; the browser only gets its digest).
 */
export default function PlatformError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <ConsoleStatus
      title="Something went wrong"
      text="This page could not be loaded; try again, and if it keeps happening, check the manager logs."
      homeHref="/platform"
      homeLabel="Back to the platform console"
      docsUrl={PLATFORM_DOCS_URL}
      onRetry={reset}
    />
  );
}
