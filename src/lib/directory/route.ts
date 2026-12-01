import { currentTenantId } from "@/lib/tenant/context";
import { getDirectoryBindPassword, type BoundConnector, type DirectoryView } from "@/lib/directory/config";
import type { DirectoryCall } from "@/lib/connector/dataplane";

// How a directory is reached: through the connectors bound to it, online ones
// first, then by failover priority. The bind password only ever travels with
// a connector id taken from the directory's own binding, read under the
// tenant scope -- never from the request.

/** Bound, not revoked, online first, then by priority (stable). */
export function connectorOrder(list: BoundConnector[]): BoundConnector[] {
  return list
    .filter((c) => c.status !== "REVOKED")
    .map((c, i) => ({ c, i }))
    .sort((a, b) => Number(b.c.online) - Number(a.c.online) || a.c.priority - b.c.priority || a.i - b.i)
    .map((x) => x.c);
}

/**
 * Errors another connector may not share: this connector is not connected, or
 * cannot reach the directory from where it stands (another network, its own
 * egress allowlist). A bind, TLS or search error is the directory's answer and
 * would be the same through any connector, so it is returned as is.
 */
export function isFailoverError(msg: string | undefined | null): boolean {
  if (!msg) return false;
  return /connector offline|directory unreachable|target not allowed|session shutdown|stream reset|broken pipe/i.test(msg);
}

export const NO_CONNECTOR = "No connector is bound to this directory. Choose one in its settings and save.";

type Attempt<T> = T & { error?: string };

/**
 * Runs `call` with the directory's connectors in order until one gives an
 * answer that is not a failover error, or `deadline` (epoch ms) leaves no
 * time for another attempt. Returns the last answer and which connector gave it.
 */
export async function callDirectory<T>(
  dir: Pick<DirectoryView, "id" | "host" | "port" | "security" | "insecureSkipVerify" | "caCertPem" | "baseDN" | "bindDN" | "connectors">,
  call: (base: DirectoryCall, remainingMs: number) => Promise<Attempt<T>>,
  none: (message: string) => Attempt<T>,
  opts: { deadline?: number; minAttemptMs?: number } = {},
): Promise<{ result: Attempt<T>; connectorId: string | null; tried: string[] }> {
  const order = connectorOrder(dir.connectors);
  if (order.length === 0) return { result: none(NO_CONNECTOR), connectorId: null, tried: [] };
  const bindPassword = (await getDirectoryBindPassword(dir.id)) ?? "";
  const tenantId = currentTenantId();
  const tried: string[] = [];
  let last: { result: Attempt<T>; connectorId: string | null } | null = null;
  for (const c of order) {
    const remaining = opts.deadline ? opts.deadline - Date.now() : Infinity;
    if (last && remaining < (opts.minAttemptMs ?? 500)) break;
    tried.push(c.id);
    const result = await call(
      {
        tenantId, connectorId: c.id, host: dir.host, port: dir.port, security: dir.security,
        insecureSkipVerify: dir.insecureSkipVerify, caCertPem: dir.caCertPem, baseDN: dir.baseDN, bindDN: dir.bindDN, bindPassword,
      },
      remaining,
    );
    last = { result, connectorId: c.id };
    if (!isFailoverError(result.error)) break;
  }
  return { ...last!, tried };
}
