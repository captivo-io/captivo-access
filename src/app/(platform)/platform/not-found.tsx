import { ConsoleStatus } from "@/components/console-status";
import { PLATFORM_DOCS_URL } from "@/lib/docs-url";

export const metadata = { title: "Page not found" };

/** An unknown /platform address (or a tenant that does not exist), in the platform console's shell. */
export default function PlatformNotFound() {
  return (
    <ConsoleStatus
      title="Page not found"
      text="There is nothing at this address; check the link or go back to the platform console."
      homeHref="/platform"
      homeLabel="Back to the platform console"
      docsUrl={PLATFORM_DOCS_URL}
    />
  );
}
