import { isIP } from "node:net";

// The original client IP of a console request, read from the front proxy's
// headers. nginx and the shipped Caddyfile set X-Real-IP to the connecting
// address; without it, the rightmost X-Forwarded-For hop is the one our own
// proxy appended. Only a real address counts: it names a rate limit and goes
// into the audit log.
function address(v: string | undefined | null): string | undefined {
  let s = (v ?? "").trim();
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(s) ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(s);
  if (m) s = m[1];
  return isIP(s) ? s : undefined;
}

export function clientIp(headers: Headers): string | undefined {
  return address(headers.get("x-real-ip")) ?? address(headers.get("x-forwarded-for")?.split(",").at(-1));
}
