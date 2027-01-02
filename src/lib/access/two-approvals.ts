import { isDeepStrictEqual } from "node:util";

// Two approvals (Site.twoApprovals): access to the resource starts only after two
// different people said yes, neither of them the person who gets it. Db-free rules;
// grants.ts applies them, and every route that gives access goes through there.

export type ApprovalStep =
  /** This yes completes the approval. */
  | "approve"
  /** This yes is the first of two. */
  | "first"
  /** The same person already gave the first one. */
  | "second_person"
  /** Nobody approves their own access here. */
  | "own_request";

export function approvalStep(g: {
  twoApprovals: boolean;
  userId: string;
  firstApprovedById: string | null;
  /** The first approver is still active and may still approve; otherwise their yes no longer counts. */
  firstStands: boolean;
}, approverId: string): ApprovalStep {
  if (!g.twoApprovals) return "approve";
  if (g.userId === approverId) return "own_request";
  if (!g.firstApprovedById || !g.firstStands) return "first";
  return g.firstApprovedById === approverId ? "second_person" : "approve";
}

export interface GrantTerms {
  startsAt: Date | null;
  endsAt: Date | null;
  schedule: unknown;
  checkoutDenied: boolean;
  checkoutMinutes: number | null;
}

/**
 * Does the change give more than was approved? An earlier start, a later end,
 * other hours (hours where there were none only take away), or the password.
 */
export function givesMore(before: GrantTerms, change: Partial<GrantTerms>): boolean {
  const { startsAt, endsAt, schedule, checkoutDenied, checkoutMinutes } = change;
  if (startsAt !== undefined && before.startsAt && (!startsAt || startsAt < before.startsAt)) return true;
  if (endsAt !== undefined && before.endsAt && (!endsAt || endsAt > before.endsAt)) return true;
  if (schedule !== undefined && before.schedule != null && !isDeepStrictEqual(before.schedule, schedule)) return true;
  if (checkoutDenied === false) {
    if (before.checkoutDenied) return true;
    // No length means the resource's own limit, the longest there is.
    if (checkoutMinutes !== undefined && before.checkoutMinutes !== null && (checkoutMinutes === null || checkoutMinutes > before.checkoutMinutes)) return true;
  }
  return false;
}
