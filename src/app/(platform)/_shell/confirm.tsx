"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Modal } from "@/app/(app)/_shell/modal";

interface Ask { title: string; message: string; confirmLabel: string; danger: boolean; typeToConfirm?: string; resolve: (ok: boolean) => void }

/**
 * The console's confirmation for disruptive actions (README §12.5): Suspend,
 * Delete (the operator types the slug), Revoke invite, End sessions. Built on
 * the console's Modal, so it has its focus trap, Esc, and focus return.
 */
export function useConfirmAction() {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [typed, setTyped] = useState("");
  const inputId = useId();
  const confirm = useCallback(
    (o: { title: string; message: string; confirmLabel: string; danger?: boolean; typeToConfirm?: string }) =>
      new Promise<boolean>((resolve) => {
        setTyped("");
        setAsk({ ...o, danger: o.danger ?? true, resolve });
      }),
    [],
  );
  const done = (ok: boolean) => {
    ask?.resolve(ok);
    setAsk(null);
  };
  // The Modal focuses its first control (the close button); with a slug to type,
  // the field is where the operator's hands go.
  useEffect(() => {
    if (!ask?.typeToConfirm) return;
    const t = setTimeout(() => document.getElementById(inputId)?.focus(), 0);
    return () => clearTimeout(t);
  }, [ask, inputId]);
  const ready = !ask?.typeToConfirm || typed.trim() === ask.typeToConfirm;
  const dialog = ask ? (
    <Modal open onClose={() => done(false)} title={ask.title} size="sm">
      <form
        className="pc-confirm"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) done(true);
        }}
      >
        <p>{ask.message}</p>
        {ask.typeToConfirm ? (
          <div className="pc-field" style={{ marginBottom: 14 }}>
            <label htmlFor={inputId}>
              <span>Type <code className="pc-code">{ask.typeToConfirm}</code> to confirm</span>
            </label>
            <input id={inputId} className="pc-input mono" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} aria-invalid={typed.length > 0 && !ready} />
          </div>
        ) : null}
        <div className="pc-dialog-foot">
          <span className="pc-foot-hint">Recorded in the platform audit log.</span>
          <button type="button" className="pc-btn sm" onClick={() => done(false)}>Cancel</button>
          <button type="submit" className={`pc-btn sm ${ask.danger ? "danger" : "primary"}`} disabled={!ready}>{ask.confirmLabel}</button>
        </div>
      </form>
    </Modal>
  ) : null;
  return { confirm, dialog };
}
