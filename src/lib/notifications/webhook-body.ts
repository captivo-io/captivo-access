/**
 * What the workspace's notification webhook receives. Slack and Microsoft Teams
 * only show a message in their own shape; any other endpoint gets JSON.
 *
 * Names and reasons are typed by the people who ask for access. In a chat they
 * are plain text: no mention of a whole channel, no link, no markup.
 * Pure, so the Policy form can use it too.
 */
export const WEBHOOK_FORMATS = ["auto", "json", "slack", "teams"] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number];

/**
 * "auto" knows Slack by its address. The address of a Teams workflow looks like
 * that of any other Azure logic app, so Teams has to be chosen.
 */
export function webhookShape(format: string | null | undefined, url: string): "json" | "slack" | "teams" {
  if (format === "json" || format === "slack" || format === "teams") return format;
  return /^https:\/\/hooks\.slack\.com\//i.test(url.trim()) ? "slack" : "json";
}

export interface WebhookEvent {
  event: "site_down" | "site_recovered" | "access_request" | "moderation_request" | "unusual_access" | "access_not_recognized" | "test";
  title: string;
  /** One sentence, the `text` of the JSON. */
  text: string;
  /** The other members of the JSON; what is undefined is left out. */
  data: Record<string, string | undefined>;
  lines: [label: string, value: string | undefined | null][];
  link?: { label: string; url: string };
}

const MAX = 300;
/** One line of visible text: control, direction and zero-width characters go. */
function plain(s: string): string {
  const chars = [...s.replace(/[\p{Cc}\p{Cf}\u2028\u2029\s]+/gu, " ").trim()];
  return chars.length > MAX ? chars.slice(0, MAX - 1).join("") + "…" : chars.join("");
}
const shown = (e: WebhookEvent) => e.lines.flatMap(([label, v]) => (v && plain(v) ? [{ label, value: plain(v) }] : []));
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function slack(e: WebhookEvent): unknown {
  // verbatim: Slack does not look for links and names in it.
  const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text, verbatim: true } });
  const text = [`*${esc(plain(e.title))}*`, ...shown(e).map((l) => `${l.label}: ${esc(l.value)}`)].join("\n");
  return {
    text: `Captivo Access: ${esc(plain(e.title))}`,
    blocks: [section(text), ...(e.link ? [section(`<${esc(e.link.url)}|${esc(e.link.label)}>`)] : [])],
  };
}

/** TextRun shows its text as it is; a TextBlock would read Markdown in it. */
function teams(e: WebhookEvent): unknown {
  const line = (...inlines: Record<string, unknown>[]) => ({ type: "RichTextBlock", inlines: inlines.map((i) => ({ type: "TextRun", ...i })) });
  return {
    type: "message",
    attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null,
      content: {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.2",
        fallbackText: `Captivo Access: ${plain(e.title)}`,
        body: [
          line({ text: plain(e.title), weight: "bolder", size: "medium" }),
          ...shown(e).map((l) => line({ text: `${l.label}: `, isSubtle: true }, { text: l.value })),
          line({ text: "Captivo Access", size: "small", isSubtle: true }),
        ],
        ...(e.link ? { actions: [{ type: "Action.OpenUrl", title: e.link.label, url: e.link.url }] } : {}),
      },
    }],
  };
}

export function webhookBody(format: string | null | undefined, url: string, e: WebhookEvent, at: Date): unknown {
  const shape = webhookShape(format, url);
  if (shape === "slack") return slack(e);
  if (shape === "teams") return teams(e);
  return { text: e.text, event: e.event, ...e.data, at: at.toISOString() };
}

export const testEvent = (): WebhookEvent => ({
  event: "test", title: "Test message", text: "Test from Captivo Access: notifications reach this webhook.",
  data: { site: "Example resource" }, lines: [["Result", "Captivo Access can write to this channel."]],
});

export function siteEvent(type: "site_down" | "site_recovered", site: string, detail: string | null): WebhookEvent {
  const down = type === "site_down";
  return {
    event: type, title: down ? "Resource down" : "Resource recovered",
    text: down ? `${site} is down${detail ? ": " + detail : ""}` : `${site} recovered`,
    data: { site, detail: detail ?? undefined }, lines: [["Resource", site], ["Detail", detail]],
  };
}

export function requestEvent(o: { person: string; email: string; site: string; reason?: string | null; ticket?: string | null; moreTime?: boolean; consoleUrl: string }): WebhookEvent {
  const url = `${o.consoleUrl}/admin/grants`;
  return {
    event: "access_request", title: o.moreTime ? "More time asked for" : "Access request",
    text: `${o.person} (${o.email}) asks for ${o.moreTime ? "more time on " : ""}${o.site}`,
    data: { person: o.person, email: o.email, site: o.site, reason: o.reason || undefined, ticket: o.ticket || undefined, moreTime: o.moreTime ? "yes" : undefined, url },
    lines: [["Person", `${o.person} (${o.email})`], ["Resource", o.site], ["Reason", o.reason], ["Ticket", o.ticket]],
    link: { label: "Review in the console", url },
  };
}

export function secondApprovalEvent(o: { person: string; email: string; site: string; by: string | null; consoleUrl: string }): WebhookEvent {
  const url = `${o.consoleUrl}/admin/grants`;
  return {
    event: "access_request", title: o.by ? "One more approval needed" : "Two approvals needed",
    text: `${o.person} (${o.email}) is waiting for access to ${o.site}${o.by ? `; ${o.by} approved it` : ""}`,
    data: { person: o.person, email: o.email, site: o.site, approvedBy: o.by ?? undefined, url },
    lines: [["Person", `${o.person} (${o.email})`], ["Resource", o.site], ["Approved by", o.by]],
    link: { label: "Review in the console", url },
  };
}

export function unusualEvent(o: { person: string; email: string; site: string; ip: string | null; when: string; why: string[]; consoleUrl: string }): WebhookEvent {
  const url = `${o.consoleUrl}/admin/live`;
  return {
    event: "unusual_access", title: "Unusual access",
    text: `${o.person} (${o.email}) connected to ${o.site}${o.ip ? ` from ${o.ip}` : ""}. ${o.why.join(" ")}`,
    data: { person: o.person, email: o.email, site: o.site, ip: o.ip ?? undefined, url },
    lines: [["Person", `${o.person} (${o.email})`], ["Resource", o.site], ["Address", o.ip], ["Time", o.when], ["Why", o.why.join(" ")]],
    link: { label: "Open live sessions", url },
  };
}

export function notRecognizedEvent(o: { person: string; email: string; site: string; ip: string | null; when: string; consoleUrl: string }): WebhookEvent {
  const url = `${o.consoleUrl}/admin/users`;
  return {
    event: "access_not_recognized", title: "Connection not recognized",
    text: `${o.person} (${o.email}) says the connection to ${o.site}${o.ip ? ` from ${o.ip}` : ""} was not them. Their sessions and sign-ins were ended.`,
    data: { person: o.person, email: o.email, site: o.site, ip: o.ip ?? undefined, url },
    lines: [["Person", `${o.person} (${o.email})`], ["Resource", o.site], ["Address", o.ip], ["Time", o.when], ["Done", "Their sessions and sign-ins were ended."]],
    link: { label: "Open users", url },
  };
}

export function moderationEvent(o: { person: string; email: string; site: string; consoleUrl: string }): WebhookEvent {
  const url = `${o.consoleUrl}/admin/live`;
  return {
    event: "moderation_request", title: "Moderator needed", text: `${o.person} (${o.email}) is waiting to start a session on ${o.site}`,
    data: { person: o.person, email: o.email, site: o.site, url },
    lines: [["Person", `${o.person} (${o.email})`], ["Resource", o.site]], link: { label: "Open live sessions", url },
  };
}
