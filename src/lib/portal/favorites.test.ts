import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
import { portalDescription } from "./favorites";
import { favoritesFirst } from "./favorites-order";

describe("My access order and descriptions", () => {
  it("puts favourites first and keeps each half in its own order", () => {
    const rows = ["a", "b", "c", "d"].map((siteId) => ({ siteId }));
    expect(favoritesFirst(rows, new Set(["d", "b", "gone"])).map((r) => r.siteId)).toEqual(["b", "d", "a", "c"]);
    expect(favoritesFirst(rows, new Set()).map((r) => r.siteId)).toEqual(["a", "b", "c", "d"]);
  });

  it("shows what an admin wrote, never the sentence account discovery used to write", () => {
    expect(portalDescription("  Month-end close only ")).toBe("Month-end close only");
    expect(portalDescription("   ")).toBeNull();
    expect(portalDescription(null)).toBeNull();
    expect(portalDescription('Taken over from "DC01 (domain admin)" by account discovery.')).toBeNull();
    expect(portalDescription("Taken over from the old team")).toBe("Taken over from the old team");
  });
});
