"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { startRegistration } from "@simplewebauthn/browser";
import { LocalTime } from "@/app/(app)/_shell/local-time";
import { NavIcon } from "@/app/(app)/_shell/nav-icons";
import { AccountHead } from "./account-head";

/** One of the person's local passkeys, as the Captivo-managed page lists it. */
export interface LocalPasskeyRow { id: string; label: string; createdAt: string; lastUsedAt: string | null; emergency: boolean }

const ERRORS: Record<string, string> = {
  owners_only: "Only workspace owners can have an emergency passkey.",
  reauth_required: "Confirm with Captivo first: turning on an emergency passkey needs a fresh sign-in.",
  emergency_limit: "You already have the most emergency passkeys allowed (2). Turn one off first.",
  unauthorized: "Your session has expired, please sign in again.",
  challenge_expired: "The session timed out, please try again.",
  verification_failed: "Passkey verification failed.",
};

/**
 * Passkeys and Recovery for a person linked to Captivo ID (lib/auth/id-linked.ts):
 * sign-in, two-step and passkeys live in their Captivo account, so the forms
 * give way to a card that sends them there. What is left of their local
 * sign-in can be removed; a workspace owner also manages emergency passkeys.
 */
export function CaptivoManagedView({ tab, workspace, securityUrl, passkeys, recoverySetUp, owner, fresh, emergencyMax, emergencySession }: {
  tab: "passkeys" | "recovery";
  workspace: string | null;
  securityUrl: string | null;
  passkeys: LocalPasskeyRow[];
  recoverySetUp: boolean;
  owner: boolean;
  /** This session's Captivo ID sign-in is fresh enough to turn on an emergency passkey. */
  fresh: boolean;
  emergencyMax: number;
  /** The current sign-in used an emergency passkey. */
  emergencySession: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  const emergency = passkeys.filter((p) => p.emergency);
  const leftover = passkeys.filter((p) => !p.emergency);
  const room = emergency.length < emergencyMax;
  const reauthHref = `/api/auth/oidc/start?reauth=1&returnTo=${encodeURIComponent("/settings/passkeys")}`;

  async function call(key: string, url: string, init: RequestInit, done: string) {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch(url, init);
      const r = await res.json().catch(() => ({}));
      if (!res.ok || !r?.ok) { setError(ERRORS[r?.error] ?? "That didn't work, please try again."); return; }
      setToast(done);
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  const setEmergency = (id: string, on: boolean) =>
    call(id, `/api/passkeys/${id}/emergency`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on }) }, on ? "Emergency passkey turned on" : "Emergency passkey turned off");
  const removeOne = (id: string) => call(id, `/api/passkeys/${id}`, { method: "DELETE" }, "Passkey removed");
  const removeLeftover = () => call("leftover", "/api/passkeys/leftover", { method: "DELETE" }, "Local sign-in removed");

  async function addEmergency() {
    setBusy("add");
    setError(null);
    try {
      const o = await fetch("/api/auth/registration/options", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "add", emergency: true }) });
      const options = await o.json().catch(() => ({}));
      if (!o.ok) { setError(ERRORS[options?.error] ?? "Couldn't add the passkey, please try again."); return; }
      const response = await startRegistration({ optionsJSON: options });
      const v = await fetch("/api/auth/registration/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "add", emergency: true, response, label: "Emergency passkey" }) });
      const r = await v.json().catch(() => ({}));
      if (!v.ok || !r?.ok) { setError(ERRORS[r?.error] ?? "Couldn't add the passkey, please try again."); return; }
      setToast("Emergency passkey added");
      router.refresh();
    } catch (e) {
      if (!(e instanceof Error && e.name === "NotAllowedError")) setError("Couldn't add the passkey, please try again.");
    } finally {
      setBusy(null);
    }
  }

  const hasLeftover = tab === "passkeys" ? leftover.length > 0 || recoverySetUp : recoverySetUp;

  return (
    <div className="ac">
      <AccountHead tab={tab} title={tab === "passkeys" ? "My passkeys" : "Recovery"} workspace={workspace} recoveryOn
        sub={tab === "passkeys" ? "Your account is linked to Captivo ID. You sign in with Captivo." : "Your account is linked to Captivo ID. You recover it there."} />

      <section className="ac-id" aria-labelledby="ac-id-t">
        <span className="ac-id-ic"><NavIcon name="shield" size={18} /></span>
        <div className="ac-id-t">
          <b id="ac-id-t">Sign-in, two-step and passkeys are managed in your Captivo account</b>
          <span>Use <b>Sign in with Captivo</b> on the sign-in page. Passkeys and the recovery app saved in Captivo Access no longer sign you in.</span>
        </div>
        {securityUrl && <a className="btn primary" href={securityUrl}>Open My security ↗</a>}
      </section>

      {error && <p className="notice error" role="alert">{error}</p>}

      {hasLeftover && (
        <section className="ac-idsec">
          <div className="ac-sec-h">
            <div>
              <b>Leftover local sign-in</b>
              <span>Kept but disabled: {owner && tab === "passkeys" ? "remove it, or choose an emergency passkey from it below." : "you can remove it."}</span>
            </div>
            <button type="button" className="btn danger" disabled={busy !== null} onClick={() => void removeLeftover()}>Remove all</button>
          </div>
          <div className="ac-list">
            {tab === "passkeys" && leftover.map((p) => (
              <article key={p.id} className="ac-pk off">
                <span className="ac-pk-ic"><NavIcon name="key" size={20} /></span>
                <div className="ac-pk-main">
                  <span className="ac-pk-n"><b>{p.label}</b><span className="ac-chip">DISABLED</span></span>
                  <span className="ac-pk-meta">
                    <span>Created <LocalTime iso={p.createdAt} mode="short" /></span>
                    <span>{p.lastUsedAt ? <>Last used <LocalTime iso={p.lastUsedAt} mode="short" /></> : "Not used yet"}</span>
                  </span>
                </div>
                <div className="ac-pk-act">
                  {owner && room && fresh && <button type="button" className="btn sm" disabled={busy !== null} onClick={() => void setEmergency(p.id, true)}>Use as emergency passkey</button>}
                  <button type="button" className="btn sm danger" disabled={busy !== null} onClick={() => void removeOne(p.id)}>Remove</button>
                </div>
              </article>
            ))}
            {recoverySetUp && (
              <article className="ac-pk off">
                <span className="ac-pk-ic"><NavIcon name="shield" size={20} /></span>
                <div className="ac-pk-main">
                  <span className="ac-pk-n"><b>Recovery app</b><span className="ac-chip">DISABLED</span></span>
                  <span className="ac-pk-meta"><span>Authenticator codes no longer recover this account.</span></span>
                </div>
                {tab === "recovery" && (
                  <div className="ac-pk-act">
                    <button type="button" className="btn sm danger" disabled={busy !== null} onClick={() => void call("totp", "/api/recovery", { method: "DELETE" }, "Recovery app removed")}>Remove</button>
                  </div>
                )}
              </article>
            )}
          </div>
        </section>
      )}

      {owner && tab === "passkeys" && (
        <section className="ac-idsec">
          <div className="ac-sec-h">
            <div>
              <b>Emergency passkey</b>
              <span>Owners only · off unless you turn it on · at most {emergencyMax}</span>
            </div>
            {room && !emergencySession && (fresh
              ? <button type="button" className="btn" disabled={busy !== null} onClick={() => void addEmergency()}>+ Add an emergency passkey</button>
              : <a className="btn" href={reauthHref}>Confirm with Captivo to turn one on</a>)}
          </div>
          <p className="ac-note">
            Use it only when Captivo ID cannot be reached, for example during an outage or from a network that blocks it.
            It signs you in to this workspace without Captivo ID. Every use is recorded in the audit log and e-mailed to all
            owners, the console shows &ldquo;Emergency sign-in&rdquo; on every page, and the session ends after one hour.
            Keep it on a security key stored somewhere safe.
          </p>
          {emergency.length === 0 ? (
            <div className="au-empty">No emergency passkey. Sign-in works only through Captivo ID.</div>
          ) : (
            <div className="ac-list">
              {emergency.map((p) => (
                <article key={p.id} className="ac-pk">
                  <span className="ac-pk-ic"><NavIcon name="key" size={20} /></span>
                  <div className="ac-pk-main">
                    <span className="ac-pk-n"><b>{p.label}</b><span className="ac-chip warn">EMERGENCY</span></span>
                    <span className="ac-pk-meta">
                      <span>Created <LocalTime iso={p.createdAt} mode="short" /></span>
                      <span>{p.lastUsedAt ? <>Last used <LocalTime iso={p.lastUsedAt} mode="short" /></> : "Not used yet"}</span>
                    </span>
                  </div>
                  <div className="ac-pk-act">
                    <button type="button" className="btn sm" disabled={busy !== null} onClick={() => void setEmergency(p.id, false)}>Turn off</button>
                    <button type="button" className="btn sm danger" disabled={busy !== null} onClick={() => void removeOne(p.id)}>Remove</button>
                  </div>
                </article>
              ))}
            </div>
          )}
          {!fresh && room && leftover.length > 0 && !emergencySession && (
            <p className="ac-note">After you confirm with Captivo you can also choose one of your disabled passkeys above as an emergency passkey.</p>
          )}
        </section>
      )}

      {toast && <div className="toast" role="status"><span>✓</span>{toast}</div>}
    </div>
  );
}
