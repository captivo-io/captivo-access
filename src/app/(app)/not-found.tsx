import { ConsoleStatus } from "@/components/console-status";
import { ACCESS_DOCS_URL } from "@/lib/docs-url";

export const metadata = { title: "Page not found" };

/**
 * An unknown address inside the console (and, through the catch-alls under
 * /admin and /settings, any address there without a page), in the console's
 * own shell. Unknown addresses outside the shell get the root not-found page.
 */
export default function NotFound() {
  return (
    <ConsoleStatus
      title="Page not found"
      text="There is nothing at this address; check the link or go back to the console."
      homeHref="/"
      homeLabel="Back to the console"
      docsUrl={ACCESS_DOCS_URL}
    />
  );
}
