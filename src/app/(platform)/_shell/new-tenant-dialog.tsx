"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Modal } from "@/app/(app)/_shell/modal";
import { errorText, pfFetch, usePlatform } from "./client";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Same rule as the server (lib/tenant/constants.ts): one DNS label, 1–63 characters, no edge dash. */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The slug a name suggests: lower case, anything else to dashes, at most 32 characters. Pure. */
export function slugFromName(name: string): string {
  return name
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 32).replace(/-+$/, "");
}

type SlugState = "empty" | "checking" | "available" | "taken" | "invalid" | "reserved" | "unknown";

/**
 * New tenant (README §5.4): a dialog over Overview or Tenants, named in the URL
 * (?new=1). The slug follows the name until edited; availability is asked of
 * the server, debounced. Create stays dimmed until the form is valid, and says
 * what is missing when pressed early.
 */
export function NewTenantDialog({ onClose, onCreated, domain }: { onClose: () => void; onCreated: (slug: string, emailed: boolean) => void; domain: string | null }) {
  const { toast } = usePlatform();
  const ids = { name: useId(), slug: useId(), email: useId(), admin: useId() };
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [email, setEmail] = useState("");
  const [adminName, setAdminName] = useState("");
  const [state, setState] = useState<SlugState>("empty");
  const [hint, setHint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ slug: string; inviteUrl: string } | null>(null);
  const seq = useRef(0);

  useEffect(() => { if (!slugEdited) setSlug(slugFromName(name)); }, [name, slugEdited]);
  // A "what is missing" hint goes as soon as the form changes.
  useEffect(() => { setHint(null); }, [name, slug, email]);
  useEffect(() => {
    if (!slug) { setState("empty"); return; }
    if (!SLUG_RE.test(slug)) { setState("invalid"); return; }
    setState("checking");
    const n = ++seq.current;
    const t = setTimeout(async () => {
      const r = await pfFetch<{ state: "available" | "taken" | "invalid" }>(`/api/platform/tenants/slug-check?slug=${encodeURIComponent(slug)}`);
      if (n !== seq.current) return;
      setState(r.ok ? (r.body.state === "invalid" ? "reserved" : r.body.state) : "unknown");
    }, 300);
    return () => clearTimeout(t);
  }, [slug]);

  const slugOk = state === "available" || state === "unknown";
  const valid = name.trim().length > 0 && slugOk && EMAIL_RE.test(email.trim());
  const stateText: Record<SlugState, { t: string; tone: "" | "ok" | "bad" }> = {
    empty: { t: "", tone: "" },
    checking: { t: slugEdited ? "checking…" : "from the name", tone: "" },
    available: { t: slugEdited ? "available" : "from the name · available", tone: "ok" },
    taken: { t: "already taken", tone: "bad" },
    invalid: { t: "letters, digits, dashes", tone: "bad" },
    reserved: { t: "reserved name", tone: "bad" },
    unknown: { t: "will be checked on create", tone: "" },
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid) {
      setHint(!name.trim() ? "Give the tenant a name." : !slugOk ? "Fix the slug." : "Enter the first admin’s e-mail.");
      return;
    }
    setBusy(true);
    setHint(null);
    const r = await pfFetch<{ tenant: { slug: string }; inviteUrl: string; emailed: boolean }>("/api/platform/tenants", { method: "POST", body: { name: name.trim(), slug, adminEmail: email.trim(), adminName: adminName.trim() } });
    setBusy(false);
    if (!r.ok) {
      const code = r.body.error;
      if (code === "slug_taken") setState("taken");
      setHint(code === "slug_taken" ? "That slug is already in use." : code === "invalid_slug" ? "Fix the slug." : code === "invalid_name" ? "Give the tenant a name." : errorText(code, r.status));
      return;
    }
    if (r.body.emailed) { onCreated(r.body.tenant.slug, true); return; }
    // No mail went out (no mail server for the tenant): the operator hands the link over.
    setDone({ slug: r.body.tenant.slug, inviteUrl: r.body.inviteUrl });
  }

  if (done) {
    return (
      <Modal open onClose={() => onCreated(done.slug, false)} title="Tenant created" subtitle="No mail server is set up for it, so no invite e-mail was sent." size="md">
        <div className="pc-dialog-body">
          <p style={{ margin: 0, fontSize: 14 }}>Send the first admin this invite link. It is shown once.</p>
          <div className="pc-url"><code>{done.inviteUrl}</code>
            <button type="button" className="pc-btn sm" onClick={() => { void navigator.clipboard?.writeText(done.inviteUrl).then(() => toast("Invite link copied"), () => toast("Copy failed", "bad")); }}>Copy</button>
          </div>
        </div>
        <div className="pc-dialog-foot">
          <span className="pc-foot-hint" />
          <button type="button" className="pc-btn sm primary" onClick={() => onCreated(done.slug, false)}>Open the tenant</button>
        </div>
      </Modal>
    );
  }

  const st = stateText[state];
  return (
    <Modal open onClose={onClose} title="New tenant" subtitle="Provision a tenant and its first admin invite." size="md">
      <form onSubmit={submit} noValidate>
        <div className="pc-dialog-body">
          <div className="pc-field">
            <label htmlFor={ids.name}>Tenant name</label>
            <input id={ids.name} className="pc-input" placeholder="e.g. Lumen Hotels" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </div>
          <div className="pc-field">
            <label htmlFor={ids.slug}>Slug <span className={`pc-state ${st.tone}`} aria-live="polite">{st.t}</span></label>
            <input id={ids.slug} className="pc-input mono" placeholder="lumen-hotels" maxLength={63} value={slug} aria-invalid={state === "taken" || state === "invalid" || state === "reserved"} aria-describedby={`${ids.slug}-url`}
              onChange={(e) => { setSlugEdited(true); setSlug(e.target.value.toLowerCase().replace(/\s+/g, "-")); }} autoComplete="off" spellCheck={false} />
            <div id={`${ids.slug}-url`} className="pc-preview-url">https://<b>{slug || "slug"}</b>.{domain ?? "<console domain>"}</div>
          </div>
          <div className="pc-field">
            <label htmlFor={ids.email}>First admin e-mail</label>
            <input id={ids.email} className="pc-input" type="email" placeholder="admin@company.com" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
          </div>
          <div className="pc-field">
            <label htmlFor={ids.admin}>First admin name (optional)</label>
            <input id={ids.admin} className="pc-input" maxLength={100} value={adminName} onChange={(e) => setAdminName(e.target.value)} autoComplete="off" />
            <span className="pc-hint">Leave empty to let them enter it when they accept the invite.</span>
          </div>
        </div>
        <div className="pc-dialog-foot">
          <span className={`pc-foot-hint${hint ? " bad" : ""}`} role={hint ? "alert" : undefined}>{hint ?? "An invite is sent to the first admin."}</span>
          <button type="button" className="pc-btn sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="pc-btn sm primary" aria-disabled={!valid || busy} disabled={busy}>{busy ? "Creating…" : "Create tenant"}</button>
        </div>
      </form>
    </Modal>
  );
}
