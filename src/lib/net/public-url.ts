import { BlockList, isIP } from "node:net";

// Addresses a Cloud server must not be steered at on a workspace admin's say-so
// (see guarded-fetch.ts): private, loopback, link-local, CGNAT, multicast and
// the other ranges that never belong to a public service.

const V4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) V4.addSubnet(net, bits, "ipv4");

/** The eight 16-bit groups of a valid IPv6 address (any spelling, zone removed). */
function groups(ip: string): number[] {
  let v = ip.toLowerCase().replace(/%.*$/, "");
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    v = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = v.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const mid = v.includes("::") ? Array(8 - h.length - t.length).fill("0") : [];
  return [...h, ...mid, ...t].map((g) => parseInt(g, 16));
}

function v4Of(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function privateV6(ip: string): boolean {
  const g = groups(ip);
  if (g.length !== 8 || g.some((x) => !Number.isInteger(x))) return true;
  // Global unicast is 2000::/3. Outside it only NAT64 (64:ff9b::/96) can lead
  // to a public host, and then the IPv4 address inside decides. An IPv4-mapped
  // address (::ffff:0:0/96) is that IPv4 address.
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeros(5) && g[5] === 0xffff) return V4.check(v4Of(g[6], g[7]), "ipv4");
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return V4.check(v4Of(g[6], g[7]), "ipv4");
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2002) return V4.check(v4Of(g[1], g[2]), "ipv4"); // 6to4
  if (g[0] === 0x2001 && g[1] < 0x200) return true; // Teredo and other special-purpose blocks
  return g[0] === 0x2001 && g[1] === 0xdb8; // documentation
}

export function isPrivateAddress(ip: string): boolean {
  const fam = isIP(ip);
  return fam === 4 ? V4.check(ip, "ipv4") : fam === 6 ? privateV6(ip) : true;
}
