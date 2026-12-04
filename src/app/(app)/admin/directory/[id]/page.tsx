import Link from "next/link";
import { notFound } from "next/navigation";
import { requireCapability } from "@/lib/current-user";
import { getDirectory, type DirectoryView as Dir } from "@/lib/directory/config";
import { listGroupMappings } from "@/lib/directory/mappings";
import { db } from "@/lib/db";
import { workspaceView } from "@/lib/mobile/views";
import { DirectoryView } from "../directory-view";
import { ResetAccount } from "../reset-account";
import { DeleteDirectory } from "../delete-directory";
import { withRequestTenant } from "@/lib/tenant/request";

export const dynamic = "force-dynamic";
export const metadata = { title: "Directory (LDAP/AD)" };

const BLANK: Omit<Dir, "id"> = {
  name: "", enabled: false, domain: "", netbiosName: "", upnSuffixes: [], emailDomains: [], userAttribute: "mail", priority: 100,
  host: "", port: 636, security: "LDAPS", insecureSkipVerify: false, caCertPem: "", baseDN: "", bindDN: "", hasBindPassword: false,
  resetUsername: "", resetKeys: [], lastTestedAt: null, lastTestOk: null, lastTestDetail: null, connectors: [],
};

async function AdminDirectoryPageImpl({ params }: { params: Promise<{ id: string }> }) {
  await requireCapability("configure");
  const { id } = await params;
  const isNew = id === "new";
  const [ws, found, connectors, groups, mappings, sites] = await Promise.all([
    workspaceView().catch(() => ({ name: "", slug: null as string | null })),
    isNew ? Promise.resolve(null) : getDirectory(id),
    db.connector.findMany({
      where: { status: { not: "REVOKED" } },
      select: { id: true, name: true, status: true, vaultPublicKey: true },
      orderBy: { name: "asc" },
    }),
    db.connectorGroup.findMany({ select: { id: true, name: true, members: { select: { connectorId: true } } }, orderBy: { name: "asc" } }).catch(() => []),
    isNew ? Promise.resolve([]) : listGroupMappings(id),
    db.site.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  if (!isNew && !found) notFound();
  const dir = found ?? { id: "", ...BLANK };

  const initial = {
    name: dir.name, enabled: dir.enabled, domain: dir.domain, netbiosName: dir.netbiosName, upnSuffixes: dir.upnSuffixes,
    emailDomains: dir.emailDomains, userAttribute: dir.userAttribute, priority: dir.priority, connectorIds: dir.connectors.map((c) => c.id),
    host: dir.host, port: dir.port, security: dir.security, insecureSkipVerify: dir.insecureSkipVerify, caCertPem: dir.caCertPem,
    baseDN: dir.baseDN, bindDN: dir.bindDN, hasBindPassword: dir.hasBindPassword,
  };
  const configured = !!(dir.connectors.length && dir.host && dir.baseDN && dir.bindDN);
  // The reset account is sealed to this directory's own connectors, and to nothing else.
  const keyed = dir.connectors.filter((c) => c.vaultPublicKey);

  return (
    <main>
      <Link href="/admin/directory" className="btn sm rc-back">← Directories</Link>
      <div className="page-head">
        <div>
          <div className="eyebrow">Identity &amp; access{ws.slug ? ` · ${ws.slug}` : ""} · Directory</div>
          <h1>{isNew ? "Add a directory" : dir.name}</h1>
          <p>
            {isNew
              ? "One Active Directory forest or LDAP server, reached through the connectors you choose. Add it, test it, then map its groups."
              : "Its connectors, service account and group mappings apply only to people who belong to this directory."}
          </p>
        </div>
        {!isNew && <DeleteDirectory id={dir.id} name={dir.name} />}
      </div>
      <DirectoryView
        key={dir.id || "new"}
        directoryId={isNew ? null : dir.id}
        initial={initial}
        configured={configured}
        lastTestOk={dir.lastTestOk}
        lastTestDetail={dir.lastTestDetail}
        connectors={connectors.map((c) => ({ id: c.id, name: c.name, online: c.status === "ONLINE" }))}
        groups={groups.map((g) => ({ id: g.id, name: g.name, memberIds: g.members.map((m) => m.connectorId) }))}
        mappings={mappings}
        sites={sites}
      />
      {!isNew && <ResetAccount
        directoryId={dir.id} directoryName={dir.name}
        host={dir.host} port={dir.port} security={dir.security} username={dir.resetUsername}
        missingFor={dir.resetUsername ? keyed.filter((c) => !dir.resetKeys.includes(c.vaultPublicKey!)).map((c) => c.name) : []}
        keys={keyed.map((c) => ({ name: c.name, key: c.vaultPublicKey!, kem: c.vaultKemKey }))}
      />}
    </main>
  );
}

export default async function AdminDirectoryPage(...args: Parameters<typeof AdminDirectoryPageImpl>) {
  return withRequestTenant(() => AdminDirectoryPageImpl(...args));
}
