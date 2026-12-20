/**
 * How to reach Captivo support, as a phrase that completes a sentence such as
 * "To restore it, …": the support desk in Captivo ID when this installation
 * has one (`url`, from supportUrl), with the e-mail address kept beside it,
 * and the address alone where there is none (self-hosted, not configured).
 */
export function SupportContact({ url, email }: { url: string | null; email: string }) {
  const mail = <a href={`mailto:${email}`}>{email}</a>;
  if (!url) return <>write to {mail}</>;
  return <><a href={url}>open a support request</a> or write to {mail}</>;
}
