import { USE_KIND_LABEL, type AccountUse } from "@/lib/vault/usage";

export function UseRow({ u }: { u: AccountUse }) {
  return (
    <li className="rf-row">
      <span className="rf-row-t">
        <b>{u.label || u.name}</b>
        <span className="cell-sub">{USE_KIND_LABEL[u.kind]}{u.label && u.label !== u.name ? <> · <span className="mono">{u.name}</span></> : ""}{u.state ? ` · ${u.state}` : ""}</span>
      </span>
    </li>
  );
}
