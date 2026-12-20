import { notFound } from "next/navigation";

// Any /platform address without a page: the platform console's own "Page not
// found" (platform/not-found.tsx) inside the console shell, with a 404,
// instead of the root page outside it. The layout above has already checked
// that this is a platform operator; anyone else gets the root page.
export default function Missing(): never {
  notFound();
}
