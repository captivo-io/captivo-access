import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { appRedirect } from "@/lib/mobile/handoff";

const SRC = readFileSync(path.join(__dirname, "route.ts"), "utf-8");
const BODY = SRC.slice(SRC.indexOf("const forApp"));

/**
 * 2026-12-04: the Captivo Admin app, signed in to Portal as the platform
 * operator, asked the platform host for an Access sign-in; the person signed
 * in at Captivo ID with a workspace member's account. The callback forwarded
 * that account to its own workspace, dropping the return to
 * /api/mobile/auth/finish, and the app's browser sheet stayed open on a web
 * console the app never connected to. Every outcome of an app sign-in now
 * goes back to the app.
 */
describe("an app sign-in always returns to the app", () => {
  it("is recognised by the return to the app's finish step", () => {
    expect(SRC).toContain("const APP_FINISH = `${HANDOFF_PATH}/finish`;");
    expect(SRC).toContain("const forApp = saved.returnTo === APP_FINISH;");
  });

  it("every refusal after the state is read goes through refuse(), never straight to /login", () => {
    expect(BODY).not.toMatch(/return fail\(req,/);
    expect(BODY.match(/return refuse\(/g)?.length ?? 0).toBeGreaterThan(15);
    expect(SRC).toContain("(forApp ? backToApp(error, reason) : fail(req, error, reason))");
  });

  it("is not forwarded to another workspace, nor offered workspace creation", () => {
    const forward = SRC.indexOf("return NextResponse.redirect(`https://${existingSlug}.${domain}`)");
    const refuseForward = SRC.indexOf('if (forApp) return backToApp("not_admin", "app sign-in on the platform host by a workspace member")');
    expect(refuseForward).toBeGreaterThan(-1);
    expect(refuseForward).toBeLessThan(forward);
    const create = SRC.indexOf('NextResponse.redirect(new URL("/workspace/new"');
    const refuseCreate = SRC.indexOf('if (forApp) return backToApp("not_admin", "app sign-in on the platform host by an organisation with no workspace")');
    expect(refuseCreate).toBeGreaterThan(-1);
    expect(refuseCreate).toBeLessThan(create);
  });

  it("clears the handoff cookie when it hands back, so the challenge goes nowhere else", () => {
    const fn = SRC.slice(SRC.indexOf("async function backToApp"), SRC.indexOf("async function handler"));
    expect(fn).toContain("NextResponse.redirect(appRedirect({ error }))");
    expect(fn).toContain('res.cookies.set(HANDOFF_COOKIE, "", { path: HANDOFF_PATH, maxAge: 0');
  });

  it("the step-up round trip keeps the return to the app", () => {
    expect(SRC).toContain('again.searchParams.set("returnTo", saved.returnTo);');
  });

  it("hands back on the app's own scheme", () => {
    expect(appRedirect({ error: "not_admin" })).toBe("captivo://auth/access?error=not_admin");
  });
});
