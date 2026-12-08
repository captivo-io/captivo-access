/**
 * The SSO page where Captivo ID is configured (Cloud). Admins and operators
 * sign in with Captivo ID; a customer who wants their own identity provider
 * connects it to their organisation there (Enterprise sign-in), and it then
 * applies to every Captivo product with the organisation's rules. Nothing is
 * set up here any more (lib/auth/oidc-source.ts).
 */
export const ID_SSO_DOC_URL = "https://captivo.io/en/docs/id-kurumsal-giris";

/** Captivo ID's Enterprise sign-in page for the workspace's organisation, or its account page when the organisation is not known. */
export function enterpriseSignInUrl(accountUrl: string, orgId: string | null): string {
  return orgId ? `${accountUrl}/org/${encodeURIComponent(orgId)}/sso` : accountUrl;
}

export function CaptivoSso({ accountUrl, orgId, slug }: { accountUrl: string; orgId: string | null; slug: string | null }) {
  return (
    <main>
      <div className="page-head">
        <div>
          <div className="eyebrow">Identity &amp; access{slug ? ` · ${slug}` : ""}</div>
          <h1>Single sign-on</h1>
          <p>Admins and operators sign in with Captivo ID. To use your own identity provider, connect it to your organisation in Captivo ID. Vendors always use passkeys.</p>
        </div>
      </div>

      <section className="so-methods" aria-label="How people sign in">
        <div className="so-method">
          <span className="so-method-ic p" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
          </span>
          <span className="so-method-t"><span className="so-method-who">Admin &amp; operator</span><b>Captivo ID</b><span className="cell-sub">Sign in with Captivo, with your own identity provider behind it when your organisation connects one.</span></span>
        </div>
        <div className="so-method">
          <span className="so-method-ic a" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="7.5" cy="15.5" r="4.5" /><path d="M10.5 12.5 21 2" /><path d="M16 7l3 3" /></svg>
          </span>
          <span className="so-method-t"><span className="so-method-who">Vendor</span><b>Passkey</b><span className="cell-sub">Unchanged. Single sign-on does not apply to vendors.</span></span>
        </div>
      </section>

      <div className="so-card">
        <div className="so-card-head">
          <span className="so-card-t">
            <span className="so-card-title">Use your own identity provider</span>
            <span className="cell-sub">Microsoft Entra, Google Workspace, Okta, or any OIDC or SAML provider.</span>
          </span>
        </div>
        <div className="so-body">
          <ol className="so-steps-list">
            <li>Open <b>Enterprise sign-in</b> for your organisation in Captivo ID (organisation owners).</li>
            <li>Connect your provider and verify your e-mail domain. You can map your groups to roles and turn off password sign-in for your people.</li>
            <li>From then on, <b>Sign in with Captivo</b> takes your people to your provider. It applies to Captivo Access and Captivo Portal together, with your organisation&apos;s two-step, session and sign-out rules.</li>
          </ol>
        </div>
        <div className="so-foot">
          <a className="btn primary" href={enterpriseSignInUrl(accountUrl, orgId)}>Open Enterprise sign-in in Captivo ID</a>
          <a className="btn" href={ID_SSO_DOC_URL} target="_blank" rel="noopener noreferrer">How to connect a provider</a>
        </div>
      </div>
    </main>
  );
}
