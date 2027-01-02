"use client";

import { useState } from "react";

export function NotMeForm({ token }: { token: string }) {
  const [state, setState] = useState<"ask" | "busy" | "sent" | "mine">("ask");
  const [error, setError] = useState<string | null>(null);

  async function report() {
    setError(null);
    setState("busy");
    try {
      const r = await fetch("/api/auth/not-me", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      if (r.ok) { setState("sent"); return; }
      setError(r.status === 429 ? "Too many tries. Wait a minute and try again." : "This link no longer works. Tell your administrator.");
    } catch {
      setError("It could not be sent. Try again, or tell your administrator.");
    }
    setState("ask");
  }

  if (state === "mine") return <p className="notice" role="status">Good. There is nothing to do; you can close this page.</p>;
  if (state === "sent") {
    return <p className="notice" role="status">Your administrators were told, and everything that was open in your name was ended. Sign in again when you need to. If somebody else may have your password or device, tell your administrator now.</p>;
  }
  return (
    <>
      {error && <p className="notice error" role="alert">{error}</p>}
      <p>If it was not you, everything open in your name ends at once, on every device, and your administrators are told.</p>
      <button type="button" className="btn primary" disabled={state === "busy"} onClick={() => void report()}>{state === "busy" ? "Sending…" : "It was not me"}</button>
      <button type="button" className="btn" style={{ marginTop: 10 }} disabled={state === "busy"} onClick={() => setState("mine")}>It was me</button>
    </>
  );
}
