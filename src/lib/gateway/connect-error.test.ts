import { describe, it, expect } from "vitest";
import { sessionFailure } from "./connect-error";

describe("sessionFailure", () => {
  it("names a refused RDP sign-in and keeps guacd's text as the detail", () => {
    const f = sessionFailure({ code: 0x0301, message: "Authentication failure (invalid credentials?)" });
    expect(f.title).toBe("The computer rejected the sign-in");
    expect(f.hint).toContain("DOMAIN\\user");
    expect(f.detail).toBe("Authentication failure (invalid credentials?)");
  });

  it("names the customer's own vault when the password came from there", () => {
    const f = sessionFailure({ code: 0x0301, message: "Aborted. See logs." }, "CyberArk");
    expect(f.hint).toContain("The password came from CyberArk");
    expect(f.hint).not.toContain("saved for this resource");
    expect(sessionFailure({ code: 0x0203 }, "CyberArk").title).toBe("The computer could not be reached");
  });

  it("says the target could not be reached for upstream errors", () => {
    for (const code of [0x0203, 0x0207, 0x0208]) expect(sessionFailure({ code }).title).toBe("The computer could not be reached");
  });

  it("says the password could not be fetched from the customer's vault, with the vault's answer", () => {
    const f = sessionFailure({ code: 0x0f01, message: "could not get the password from CyberArk: CyberArk refused the sign-in (401)" });
    expect(f.title).toBe("The password could not be fetched");
    expect(f.detail).toContain("CyberArk refused the sign-in (401)");
  });

  it("falls back to the generic message without a status", () => {
    expect(sessionFailure(undefined)).toEqual({
      title: "The session ended or could not start",
      hint: "Try again. If it keeps happening, ask an administrator of this workspace to check the resource.",
      detail: null,
    });
    expect(sessionFailure({ code: 0x0200, message: "  " }).detail).toBeNull();
  });
});
