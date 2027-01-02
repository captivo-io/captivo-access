import { renderEmail, escapeHtml } from "./layout";

export function inviteEmail(input: { name: string; link: string }): { subject: string; html: string; text: string } {
  const subject = "You've been invited to Captivo Access";
  const { html, text } = renderEmail({
    heading: subject,
    bodyLines: [
      `Hi ${escapeHtml(input.name)},`,
      "You've been invited to reach internal applications through Captivo Access. Use the button below to set up your passkey and get started.",
      "This invite link is single-use and time-limited.",
    ],
    button: { label: "Open your invite", url: input.link },
  });
  return { subject, html, text };
}

export function passkeyResetEmail(input: { name: string; link: string }): { subject: string; html: string; text: string } {
  const subject = "Set up a new passkey for Captivo Access";
  const { html, text } = renderEmail({
    heading: subject,
    bodyLines: [
      `Hi ${escapeHtml(input.name)},`,
      "An administrator removed the passkeys on your Captivo Access account. Use the button below to register a new one on this device; until you do, you can't sign in.",
      "This link is single-use and time-limited. If you didn't expect it, tell your administrator.",
    ],
    button: { label: "Set up a new passkey", url: input.link },
  });
  return { subject, html, text };
}

export function approvalRequestEmail(input: {
  vendorName: string;
  vendorEmail: string;
  siteName: string;
  consoleUrl: string;
  ticket?: { ref: string; verified: boolean } | null;
  /** More time on access the person has; it goes on until then if nobody answers. */
  moreTime?: { endsText: string } | null;
}): { subject: string; html: string; text: string } {
  const subject = `${input.moreTime ? "More time asked for" : "Access request"}: ${input.siteName}`;
  const { html, text } = renderEmail({
    heading: "Access request pending review",
    bodyLines: [
      `${escapeHtml(input.vendorName)} (${escapeHtml(input.vendorEmail)}) ${input.moreTime ? "asks for more time on" : "requested access to"} ${escapeHtml(input.siteName)}.`,
      ...(input.ticket ? [`Ticket: ${escapeHtml(input.ticket.ref)}${input.ticket.verified ? "" : " (not checked: the ticket system did not answer, or none is set up)"}.`] : []),
      input.moreTime ? `Their access ends ${escapeHtml(input.moreTime.endsText)} unless an admin approves it.` : "It stays pending — and denied — until an admin approves it.",
    ],
    button: input.consoleUrl ? { label: "Review in the console", url: `${input.consoleUrl}/admin/grants` } : undefined,
  });
  return { subject, html, text };
}

/** To the person: a connection in their name that is unlike their earlier ones. */
export function wasItYouEmail(input: { site: string; ip: string | null; when: string; network: boolean; hour: boolean; link: string; days: number }): { subject: string; html: string; text: string } {
  const subject = `Was this you? Connection to ${input.site}`;
  const why = [...(input.network ? ["from a network you have not used in the last 90 days"] : []), ...(input.hour ? ["at an hour you do not usually connect at"] : [])].join(" and ");
  const { html, text } = renderEmail({
    heading: "Was this you?",
    bodyLines: [
      `Somebody connected to ${escapeHtml(input.site)} in your name${input.ip ? ` from ${escapeHtml(input.ip)}` : ""}, ${escapeHtml(input.when)}: ${why}.`,
      "If it was you, there is nothing to do.",
      `If it was not, use the button and confirm on the page. Everything open in your name ends at once and your administrators are told. The link works for ${input.days} days.`,
    ],
    button: { label: "It was not me", url: input.link },
  });
  return { subject, html, text };
}

/** To the admins: the person says the connection was not them. */
export function notRecognizedEmail(input: { person: string; email: string; site: string; ip: string | null; when: string; consoleUrl: string }): { subject: string; html: string; text: string } {
  const subject = `Not recognized: ${input.person} says the connection to ${input.site} was not them`;
  const { html, text } = renderEmail({
    heading: "Connection not recognized",
    bodyLines: [
      `${escapeHtml(input.person)} (${escapeHtml(input.email)}) says the connection to ${escapeHtml(input.site)}${input.ip ? ` from ${escapeHtml(input.ip)}` : ""}, ${escapeHtml(input.when)}, was not them.`,
      "Their sessions and sign-ins were ended. The account still works: whoever can sign in as this person can do so again.",
      "Talk to the person. If somebody else has their device or password, disable the account until that is settled, and look at what was done in the access log and the recording.",
    ],
    button: input.consoleUrl ? { label: "Open users", url: `${input.consoleUrl}/admin/users` } : undefined,
  });
  return { subject, html, text };
}

/** Access that waits for one more yes (or for both, when an admin gave themselves access). */
export function unusualAccessEmail(input: { person: string; email: string; site: string; ip: string | null; when: string; why: string[]; consoleUrl: string }): { subject: string; html: string; text: string } {
  const subject = `Unusual access: ${input.person} on ${input.site}`;
  const { html, text } = renderEmail({
    heading: "Unusual access",
    bodyLines: [
      `${escapeHtml(input.person)} (${escapeHtml(input.email)}) connected to ${escapeHtml(input.site)}${input.ip ? ` from ${escapeHtml(input.ip)}` : ""}, ${escapeHtml(input.when)}.`,
      ...input.why.map(escapeHtml),
      "Access went on as usual. If you did not expect this, ask the person. You can end the session under Live sessions.",
    ],
    button: input.consoleUrl ? { label: "Open live sessions", url: `${input.consoleUrl}/admin/live` } : undefined,
  });
  return { subject, html, text };
}

export function secondApprovalEmail(input: { person: string; email: string; siteName: string; by: string | null; consoleUrl: string }): { subject: string; html: string; text: string } {
  const subject = `${input.by ? "One more approval needed" : "Two approvals needed"}: ${input.siteName}`;
  const { html, text } = renderEmail({
    heading: input.by ? "One more approval needed" : "Two approvals needed",
    bodyLines: [
      `${escapeHtml(input.person)} (${escapeHtml(input.email)}) is waiting for access to ${escapeHtml(input.siteName)}.`,
      input.by ? `${escapeHtml(input.by)} approved it. This resource needs a second person to approve it too; until then there is no access.` : "This resource needs two people to approve, and nobody approves their own access; until then there is no access.",
    ],
    button: input.consoleUrl ? { label: "Review in the console", url: `${input.consoleUrl}/admin/grants` } : undefined,
  });
  return { subject, html, text };
}

export function accessDecisionEmail(input: {
  decision: "approved" | "denied";
  siteName: string;
  consoleUrl: string;
}): { subject: string; html: string; text: string } {
  const approved = input.decision === "approved";
  const subject = approved ? `Access approved: ${input.siteName}` : `Access request declined: ${input.siteName}`;
  const line = approved
    ? `Your request to access ${escapeHtml(input.siteName)} was approved. It's ready in your access list.`
    : `Your request to access ${escapeHtml(input.siteName)} was declined.`;
  const { html, text } = renderEmail({
    heading: escapeHtml(subject),
    bodyLines: [line],
    button: input.consoleUrl ? { label: "Open My access", url: `${input.consoleUrl}/access` } : undefined,
  });
  return { subject, html, text };
}

export function siteEventEmail(input: {
  type: "site_down" | "site_recovered";
  siteName: string;
  detail: string | null;
  consoleUrl: string;
}): { subject: string; html: string; text: string } {
  const down = input.type === "site_down";
  const subject = down ? `Site down: ${input.siteName}` : `Site recovered: ${input.siteName}`;
  const line = down
    ? `Captivo Access can no longer reach ${escapeHtml(input.siteName)}${input.detail ? ` — ${escapeHtml(input.detail)}` : ""}.`
    : `${escapeHtml(input.siteName)} is reachable again.`;
  const { html, text } = renderEmail({
    heading: escapeHtml(subject),
    bodyLines: [line],
    button: input.consoleUrl ? { label: "View notifications", url: `${input.consoleUrl}/admin/notifications` } : undefined,
  });
  return { subject, html, text };
}

export function workspaceClosedEmail(input: {
  workspace: string;
  closedBy: string;
  restorableUntil: string; // already formatted, e.g. "18 Dec 2026"
  support: string;
  /** Captivo ID's support desk; without it the mail names the address alone. */
  supportUrl?: string | null;
}): { subject: string; html: string; text: string } {
  const subject = `Workspace closed: ${input.workspace}`;
  const contact = input.supportUrl
    ? `open a support request at <a href="${escapeHtml(input.supportUrl)}">${escapeHtml(input.supportUrl)}</a> or write to ${escapeHtml(input.support)}`
    : `write to ${escapeHtml(input.support)}`;
  const { html, text } = renderEmail({
    heading: escapeHtml(subject),
    bodyLines: [
      `${escapeHtml(input.closedBy)} closed the Captivo Access workspace <b>${escapeHtml(input.workspace)}</b>. Its console and every app stopped, all sessions ended and its connectors can no longer connect.`,
      `Its data is kept until <b>${escapeHtml(input.restorableUntil)}</b>. To restore it before then, ${contact}. After that date it is removed permanently.`,
      "If you did not expect this, contact support straight away.",
    ],
  });
  return { subject, html, text };
}

export function accessReviewEmail(input: {
  kind: "open" | "week" | "day";
  name: string;
  dueText: string;
  pending: number;
  url: string;
}): { subject: string; html: string; text: string } {
  const n = `${input.pending} grant${input.pending === 1 ? "" : "s"}`;
  const subject = input.kind === "open" ? `Access review open: ${input.name}` : `Access review due ${input.kind === "day" ? "tomorrow" : "in a week"}: ${input.name}`;
  const { html, text } = renderEmail({
    heading: escapeHtml(subject),
    bodyLines: [
      input.kind === "open"
        ? `${escapeHtml(input.name)} is open: ${n} to confirm or remove, by ${escapeHtml(input.dueText)}.`
        : `${n} in ${escapeHtml(input.name)} have no decision yet. The review closes ${escapeHtml(input.dueText)}.`,
      "Grants nobody answers for follow the review's rule when it closes: they are removed unless it was set to keep them.",
    ],
    button: input.url ? { label: "Open the review", url: input.url } : undefined,
  });
  return { subject, html, text };
}

export function accessEndingEmail(input: {
  items: { site: string; endsText: string }[];
  consoleUrl: string;
}): { subject: string; html: string; text: string } {
  const [first, ...rest] = input.items;
  const subject = rest.length ? `Your access to ${input.items.length} resources ends soon` : `Your access to ${first.site} ends soon`;
  const { html, text } = renderEmail({
    heading: escapeHtml(subject),
    bodyLines: [
      ...input.items.map((i) => `${escapeHtml(i.site)}: ends ${escapeHtml(i.endsText)}.`),
      "If you still need it, open My access and choose “Ask for more time”. An admin decides.",
    ],
    button: input.consoleUrl ? { label: "Open My access", url: `${input.consoleUrl}/access` } : undefined,
  });
  return { subject, html, text };
}

export function sessionInviteEmail(input: {
  inviter: string;
  userLabel: string;
  siteName: string;
  canControl: boolean;
  untilSessionEnds: boolean;
  expiresAt: Date;
  link: string;
}): { subject: string; html: string; text: string } {
  const subject = `Join a live session on ${input.siteName}`;
  const minutes = Math.max(1, Math.round((input.expiresAt.getTime() - Date.now()) / 60_000));
  const lasts = input.untilSessionEnds ? "until the session ends" : minutes >= 60 ? `for ${Math.round(minutes / 60)} hour${Math.round(minutes / 60) === 1 ? "" : "s"}` : `for ${minutes} minutes`;
  const { html, text } = renderEmail({
    heading: escapeHtml(subject),
    bodyLines: [
      `${escapeHtml(input.inviter)} invited you to ${input.canControl ? "watch, and if needed take control of," : "watch"} ${escapeHtml(input.userLabel)}'s session on ${escapeHtml(input.siteName)}, as it happens.`,
      `Sign in with Captivo under this address to join. The link works once, on the browser you open it in, ${lasts}.`,
      "You see only this session. Everything in it is recorded, including that you joined.",
    ],
    button: { label: "Join the session", url: input.link },
  });
  return { subject, html, text };
}

export function moderationRequestEmail(input: {
  userName: string;
  userEmail: string;
  siteName: string;
  consoleUrl: string;
}): { subject: string; html: string; text: string } {
  const subject = `Moderator needed: ${input.siteName}`;
  const { html, text } = renderEmail({
    heading: "A session is waiting for a moderator",
    bodyLines: [
      `${escapeHtml(input.userName)} (${escapeHtml(input.userEmail)}) wants to start a session on ${escapeHtml(input.siteName)}, which needs a moderator.`,
      "The session starts when a moderator joins it from Live sessions. The request waits for 10 minutes.",
    ],
    button: input.consoleUrl ? { label: "Open Live sessions", url: `${input.consoleUrl}/admin/live` } : undefined,
  });
  return { subject, html, text };
}

/** To the person: their local passkeys and recovery app no longer sign in here. */
export function localSignInRetiredEmail(input: { name: string; workspace: string; consoleUrl: string }): { subject: string; html: string; text: string } {
  const subject = "Sign in to Captivo Access with Captivo";
  const { html, text } = renderEmail({
    heading: subject,
    bodyLines: [
      `Hi ${escapeHtml(input.name)},`,
      `Your account in the workspace <b>${escapeHtml(input.workspace)}</b> is managed by Captivo ID, so it signs in with <b>Sign in with Captivo</b>. A passkey saved in Captivo Access was just used to sign in and was refused.`,
      "Your passkeys and recovery app in Captivo Access are now disabled. Sign-in, two-step verification and passkeys are managed in your Captivo account, under My security.",
      "If you did not try to sign in just now, tell your workspace owner.",
    ],
    button: input.consoleUrl ? { label: "Sign in with Captivo", url: `${input.consoleUrl}/login` } : undefined,
  });
  return { subject, html, text };
}

/** To the owners: a member's local sign-in was refused and disabled. */
export function localSignInRetiredOwnersEmail(input: { userName: string; userEmail: string; workspace: string; consoleUrl: string }): { subject: string; html: string; text: string } {
  const subject = `Local sign-in disabled: ${input.userEmail}`;
  const { html, text } = renderEmail({
    heading: escapeHtml(subject),
    bodyLines: [
      `${escapeHtml(input.userName)} (${escapeHtml(input.userEmail)}) tried to sign in to <b>${escapeHtml(input.workspace)}</b> with a passkey saved in Captivo Access. Their account is managed by Captivo ID, so the sign-in was refused.`,
      "Their local passkeys and recovery app are disabled; they sign in with Captivo from now on. Nothing else changed. The attempt is in the audit log.",
    ],
    button: input.consoleUrl ? { label: "Open the audit log", url: `${input.consoleUrl}/admin/audit` } : undefined,
  });
  return { subject, html, text };
}

/** To the person: a passkey was added to their account. */
export function passkeyAddedEmail(input: {
  name: string;
  workspace: string;
  passkey: string;
  how: "account page" | "recovery code" | "reset link";
  ip: string | null;
  userAgent: string | null;
  consoleUrl: string;
}): { subject: string; html: string; text: string } {
  const subject = `A passkey was added to your account in ${input.workspace}`;
  const via = { "account page": "from your account page", "recovery code": "with a recovery code", "reset link": "with the link your administrator sent" }[input.how];
  const { html, text } = renderEmail({
    heading: "A passkey was added to your account",
    bodyLines: [
      `Hello ${escapeHtml(input.name)}, the passkey "${escapeHtml(input.passkey)}" was added to your account in <b>${escapeHtml(input.workspace)}</b> ${via}${input.ip ? `, from ${escapeHtml(input.ip)}` : ""}. It can sign in as you from now on.`,
      ...(input.userAgent ? [`Browser: ${escapeHtml(input.userAgent.slice(0, 200))}`] : []),
      "If this was you, there is nothing to do. If not, remove the passkey in your account menu and tell your administrator now.",
    ],
    button: input.consoleUrl ? { label: "Open your passkeys", url: `${input.consoleUrl}/settings/passkeys` } : undefined,
  });
  return { subject, html, text };
}

/** To the person: their recovery app was set up, replaced or removed. */
export function recoveryAppEmail(input: {
  name: string;
  workspace: string;
  change: "set up" | "replaced" | "removed";
  ip: string | null;
  userAgent: string | null;
  consoleUrl: string;
}): { subject: string; html: string; text: string } {
  const subject = `Your recovery app in ${input.workspace} was ${input.change}`;
  const effect = input.change === "removed" ? "Its codes no longer open your account." : `Its codes can add a new passkey to your account${input.change === "replaced" ? "; the previous app's codes no longer work" : ""}.`;
  const { html, text } = renderEmail({
    heading: `Your recovery app was ${input.change}`,
    bodyLines: [
      `Hello ${escapeHtml(input.name)}, the recovery app of your account in <b>${escapeHtml(input.workspace)}</b> was ${input.change}${input.ip ? `, from ${escapeHtml(input.ip)}` : ""}. ${effect}`,
      ...(input.userAgent ? [`Browser: ${escapeHtml(input.userAgent.slice(0, 200))}`] : []),
      "If this was you, there is nothing to do. If not, tell your administrator now.",
    ],
    button: input.consoleUrl ? { label: "Open your recovery settings", url: `${input.consoleUrl}/settings/recovery` } : undefined,
  });
  return { subject, html, text };
}

/** To every owner: an emergency passkey was used or turned on. */
export function emergencyPasskeyEmail(input: {
  kind: "used" | "enabled";
  userName: string;
  userEmail: string;
  workspace: string;
  passkey: string;
  ip: string | null;
  consoleUrl: string;
}): { subject: string; html: string; text: string } {
  const used = input.kind === "used";
  const subject = used ? `Emergency sign-in: ${input.userEmail}` : `Emergency passkey turned on: ${input.userEmail}`;
  const who = `${escapeHtml(input.userName)} (${escapeHtml(input.userEmail)})`;
  const { html, text } = renderEmail({
    heading: escapeHtml(subject),
    bodyLines: used
      ? [
          `${who} signed in to <b>${escapeHtml(input.workspace)}</b> with the emergency passkey "${escapeHtml(input.passkey)}"${input.ip ? ` from ${escapeHtml(input.ip)}` : ""}. Captivo ID was bypassed for this sign-in.`,
          "The session ends within an hour and is marked as an emergency sign-in in the console. Emergency passkeys are meant for when Captivo ID cannot be reached.",
          "If this was not expected, end the session on the People page and turn the emergency passkey off.",
        ]
      : [
          `${who} turned on the emergency passkey "${escapeHtml(input.passkey)}" for <b>${escapeHtml(input.workspace)}</b>. It signs in without Captivo ID, for when Captivo ID cannot be reached.`,
          "If this was not expected, ask them to turn it off under Passkeys in their account menu.",
        ],
    button: input.consoleUrl ? { label: used ? "Open signed-in sessions" : "Open the audit log", url: `${input.consoleUrl}${used ? "/admin/users?tab=sessions" : "/admin/audit"}` } : undefined,
  });
  return { subject, html, text };
}
