"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";

/** Removes a directory after a second click; its users stay, unbound. */
export function DeleteDirectory({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/admin/directories/${id}`, { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      setError("Couldn't remove it. Try again.");
      return;
    }
    router.replace("/admin/directory");
    router.refresh();
  }

  return (
    <div className="row-actions">
      {sure ? (
        <>
          <button type="button" className="btn" onClick={() => setSure(false)} disabled={busy}>Cancel</button>
          <button type="button" className="btn danger" onClick={() => void remove()} disabled={busy} title="Its group mappings go too. People it managed become local accounts and keep the access they have.">
            {busy ? "Removing…" : `Sure? Remove ${name}`}
          </button>
        </>
      ) : (
        <button type="button" className="btn" onClick={() => setSure(true)}>Remove directory</button>
      )}
      {error && <p className="notice error" role="alert">{error}</p>}
    </div>
  );
}
