import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

/**
 * A mail awaited inside a workspace's transaction undoes the request when its
 * server is slow. Everything goes through afterCommit; a file is listed here
 * only when its answer says whether the mail went out (it then has
 * SLOW_SCOPE_BUDGET_MS), or when it sends outside any transaction.
 */
const WAITS = [
  "src/app/api/admin/invites/[id]/resend/route.ts",
  "src/app/api/admin/invites/route.ts",
  "src/app/api/admin/users/[id]/reset-passkeys/route.ts",
  "src/app/api/platform/tenants/route.ts",
  "src/lib/live/invites.ts",
  "src/lib/platform/ops.ts",
  "src/lib/platform/tenant-admin.ts",
  "src/app/api/cron/access-reviews/route.ts",
  "src/app/api/cron/tickets/route.ts",
];

describe("mail and transactions", () => {
  it("no other file waits for a mail server", () => {
    const files = execFileSync("grep", ["-rlE", "await sendMail\\(", "src", "--include=*.ts", "--include=*.tsx", "--exclude=*.test.ts"], { encoding: "utf8" });
    expect(files.trim().split("\n").sort()).toEqual([...WAITS].sort());
  });
});
