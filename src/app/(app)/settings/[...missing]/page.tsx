import { notFound } from "next/navigation";

// Any address under this part of the console that has no page: the console's
// own "Page not found" ((app)/not-found.tsx) inside the shell, with a 404,
// instead of the root page outside it.
export default function Missing(): never {
  notFound();
}
