import { describe, expect, it } from "vitest";
import { approvalStep, givesMore, type GrantTerms } from "./two-approvals";
import { twoApprovalState } from "./grants";

describe("approvalStep", () => {
  const g = { twoApprovals: true, userId: "v", firstApprovedById: null as string | null, firstStands: false };
  it("one yes is enough without the switch, also on one's own request, as before", () => {
    expect(approvalStep({ ...g, twoApprovals: false }, "a")).toBe("approve");
    expect(approvalStep({ ...g, twoApprovals: false }, "v")).toBe("approve");
  });
  it("needs two different people, neither of them the one who gets the access", () => {
    expect(approvalStep(g, "a")).toBe("first");
    expect(approvalStep(g, "v")).toBe("own_request");
    const one = { ...g, firstApprovedById: "a", firstStands: true };
    expect(approvalStep(one, "a")).toBe("second_person");
    expect(approvalStep(one, "b")).toBe("approve");
    expect(approvalStep(one, "v")).toBe("own_request");
  });
  it("starts again when the first approver may no longer approve", () => {
    expect(approvalStep({ ...g, firstApprovedById: "a", firstStands: false }, "b")).toBe("first");
  });
});

describe("givesMore", () => {
  const d = (h: number) => new Date(Date.UTC(2027, 0, 2, h));
  const hours = { timezone: "UTC", days: [1, 2], start: "09:00", end: "18:00" };
  const g: GrantTerms = { startsAt: d(10), endsAt: d(18), schedule: hours, checkoutDenied: true, checkoutMinutes: null };
  it.each<[string, Partial<GrantTerms>, boolean]>([
    ["nothing", {}, false],
    ["same values", { startsAt: d(10), endsAt: d(18), schedule: { end: "18:00", start: "09:00", days: [1, 2], timezone: "UTC" }, checkoutDenied: true }, false],
    ["earlier end", { endsAt: d(12) }, false],
    ["later end", { endsAt: d(19) }, true],
    ["later start", { startsAt: d(11) }, false],
    ["earlier start", { startsAt: d(9) }, true],
    ["other hours", { schedule: { ...hours, end: "20:00" } }, true],
    ["no hours", { schedule: null }, true],
    ["the password", { checkoutDenied: false }, true],
  ])("%s", (_, change, more) => expect(givesMore(g, change)).toBe(more));
  it("hours or an end where there were none only take away", () => {
    expect(givesMore({ ...g, schedule: null, endsAt: null }, { schedule: hours, endsAt: d(20) })).toBe(false);
  });
  it("a longer check-out is more, a shorter one is not", () => {
    const c = { ...g, checkoutDenied: false, checkoutMinutes: 60 };
    expect(givesMore(c, { checkoutDenied: false, checkoutMinutes: 240 })).toBe(true);
    expect(givesMore(c, { checkoutDenied: false, checkoutMinutes: null })).toBe(true);
    expect(givesMore(c, { checkoutDenied: false, checkoutMinutes: 30 })).toBe(false);
    expect(givesMore({ ...c, checkoutMinutes: null }, { checkoutDenied: false, checkoutMinutes: 30 })).toBe(false);
  });
});

describe("twoApprovalState", () => {
  const ann = { name: "Ann", email: "a@x", role: "ADMIN" as const, status: "ACTIVE" };
  const g = { userId: "v", firstApprovedById: "a", firstApprovedBy: ann, site: { twoApprovals: true } };
  it("tells each person what they can do", () => {
    expect(twoApprovalState({ ...g, site: { twoApprovals: false } }, "b")).toBeNull();
    expect(twoApprovalState(g, "b")).toEqual({ first: "Ann", canApprove: true, why: null });
    expect(twoApprovalState(g, "a")).toEqual({ first: "Ann", canApprove: false, why: "Waiting for a second person" });
    expect(twoApprovalState(g, "v")).toEqual({ first: "Ann", canApprove: false, why: "Two others decide" });
    expect(twoApprovalState({ ...g, firstApprovedBy: { ...ann, status: "DISABLED" } }, "b")).toEqual({ first: null, canApprove: true, why: null });
  });
});
