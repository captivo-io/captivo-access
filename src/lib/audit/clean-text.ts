// Text that ends up in the audit log is partly chosen by the people it is
// about (a path, a file name, a reason). PostgreSQL refuses NUL and unpaired
// surrogates, and one refused row used to take the whole batch with it: the
// log could be silenced by the person it records. The other control
// characters go too: U+001F separates the hashed fields (chain.ts).

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function auditText(s: string): string {
  return s.replace(CONTROL, "\ufffd").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

/** The same for every string inside a JSON value (admin audit metadata), keys included. */
export function auditJson<T>(v: T): T {
  if (typeof v === "string") return auditText(v) as T;
  if (Array.isArray(v)) return v.map(auditJson) as T;
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [auditText(k), auditJson(x)])) as T;
  }
  return v;
}
