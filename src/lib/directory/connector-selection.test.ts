import { describe, it, expect } from "vitest";
import { addConnectors, moveConnector, resolveConnectorBinding } from "./connector-selection";

const conns = [{ id: "a" }, { id: "b" }, { id: "c" }];

describe("resolveConnectorBinding", () => {
  it("keeps saved connectors that still resolve, in their order", () => {
    expect(resolveConnectorBinding(["c", "a"], conns)).toEqual({ ids: ["c", "a"], missing: 0 });
  });
  it("drops and counts a deleted or revoked one so the form asks for a save", () => {
    expect(resolveConnectorBinding(["gone", "b"], conns)).toEqual({ ids: ["b"], missing: 1 });
  });
  it("never picks a connector on its own: a binding hands it the bind password", () => {
    expect(resolveConnectorBinding([], conns)).toEqual({ ids: [], missing: 0 });
  });
});

describe("failover order", () => {
  it("moves one step and stops at the ends", () => {
    expect(moveConnector(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveConnector(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
    expect(moveConnector(["a", "b", "c"], "c", 1)).toEqual(["a", "b", "c"]);
  });
  it("adds a group's members after the chosen ones, without repeats", () => {
    expect(addConnectors(["b"], ["a", "b", "c"])).toEqual(["b", "a", "c"]);
  });
});
