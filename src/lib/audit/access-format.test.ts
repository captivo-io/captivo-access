import { describe, it, expect } from "vitest";
import { transferBadge, TRANSFER_VERBS, accessReasonLabel, isNativeRdpMethod } from "./access-format";

describe("transferBadge", () => {
  it("maps DOWNLOAD", () => {
    expect(transferBadge("DOWNLOAD")).toEqual({ isTransfer: true, direction: "download", partial: false, label: "Download" });
  });
  it("maps UPLOAD", () => {
    expect(transferBadge("UPLOAD")).toEqual({ isTransfer: true, direction: "upload", partial: false, label: "Upload" });
  });
  it("maps DOWNLOAD-PARTIAL as partial", () => {
    expect(transferBadge("DOWNLOAD-PARTIAL")).toEqual({ isTransfer: true, direction: "download", partial: true, label: "Download (partial)" });
  });
  it("maps UPLOAD-PARTIAL as partial", () => {
    expect(transferBadge("UPLOAD-PARTIAL")).toEqual({ isTransfer: true, direction: "upload", partial: true, label: "Upload (partial)" });
  });
  it("treats a normal HTTP method as not a transfer", () => {
    expect(transferBadge("GET")).toEqual({ isTransfer: false });
  });
  it("TRANSFER_VERBS holds exactly the four verbs", () => {
    expect([...TRANSFER_VERBS]).toEqual(["DOWNLOAD", "UPLOAD", "DOWNLOAD-PARTIAL", "UPLOAD-PARTIAL"]);
  });
});

describe("accessReasonLabel", () => {
  it("words the access check's codes", () => {
    expect(accessReasonLabel("no_grant")).toBe("No grant for this resource");
    expect(accessReasonLabel("ip_not_allowed")).toBe("Network not on the IP allowlist");
  });
  it("keeps the session length after session_close", () => {
    expect(accessReasonLabel("session_close 12m 4s")).toBe("Session closed · 12m 4s");
  });
  it("names the requests a recording replay made", () => {
    expect(accessReasonLabel("replay")).toBe("Loaded by a recording replay");
  });
  it("shows an unknown code as stored, and nothing for none", () => {
    expect(accessReasonLabel("something_new")).toBe("something_new");
    expect(accessReasonLabel(null)).toBeNull();
    expect(accessReasonLabel("")).toBeNull();
  });
});

describe("native RDP sessions", () => {
  it("name the user's own app instead of a code", () => {
    expect(accessReasonLabel("session_open native_rdp")).toBe("Session opened · own RDP app");
    expect(accessReasonLabel("session_open native_ssh")).toBe("Session opened · own SSH app");
    expect(accessReasonLabel("native_ssh_no_grant")).toBe("No grant for this resource · own SSH app");
    // A ticket refused, or its session ended, because the sign-in it came from ended.
    expect(accessReasonLabel("native_ssh_signed_out")).toBe("Signed out of Captivo · own SSH app");
    expect(accessReasonLabel("native_rdp_session_ended")).toBe("Sign-in ended by an admin · own RDP app");
    expect(accessReasonLabel("native_ssh_ticket_expired")).toBe("Command or file expired (two minutes) · own SSH app");
    expect(accessReasonLabel("native_rdp_ticket_unknown")).toBe("Unknown command or file · own RDP app");
    expect(accessReasonLabel("session_end_policy signed_out")).toBe("Session ended by policy · signed out");
    expect(accessReasonLabel("native_rdp_not_allowed")).toBe("Not allowed in the user's own app · own RDP app");
    expect(accessReasonLabel("session_open native_tcp")).toBe("Session opened · TCP tunnel");
    expect(accessReasonLabel("native_tcp_no_grant")).toBe("No grant for this resource · TCP tunnel");
    expect(accessReasonLabel("session_open kubernetes")).toBe("Session opened · own kubectl");
    expect(accessReasonLabel("session_open kubernetes_exec web/api-1")).toBe("Session opened · kubectl exec web/api-1");
    expect(accessReasonLabel("kubernetes_refused list secrets")).toBe("Refused by the resource's rules · list secrets");
    expect(accessReasonLabel("session_close 21s")).toBe("Session closed · 21s");
  });
  it("recognise the RD Gateway request they are stored under", () => {
    expect(isNativeRdpMethod("RDG_OUT_DATA")).toBe(true);
    expect(isNativeRdpMethod("GET")).toBe(false);
  });
});

describe("recorded native SSH reasons", () => {
  it("names the session and its refusals", () => {
    expect(accessReasonLabel("session_open native_ssh_recorded")).toBe("Session opened · own SSH app, recorded");
    expect(accessReasonLabel("native_ssh_port_forward")).toBe("Port forwarding refused (recorded session) · own SSH app");
    expect(accessReasonLabel("native_ssh_sftp_upload_off")).toBe("SFTP upload refused (file transfer rule) · own SSH app");
    expect(accessReasonLabel("native_ssh_host_key_changed")).toBe("The server's SSH host key changed · own SSH app");
  });

  it("shows the connector's reason after a native RDP sign-in failure", () => {
    expect(accessReasonLabel("native_rdp_sign_in_failed")).toBe("Signing in to the server failed · own RDP app");
    expect(accessReasonLabel("native_rdp_sign_in_failed: NLA: remote error: tls: internal error; TLS without NLA: refused (code 5)"))
      .toBe("Signing in to the server failed · own RDP app (NLA: remote error: tls: internal error; TLS without NLA: refused (code 5))");
  });
});
