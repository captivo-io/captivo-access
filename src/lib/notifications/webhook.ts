import { tenantFetch } from "@/lib/net/guarded-fetch";
import { getPlatformSettings, resolvedNotificationWebhookUrl } from "@/lib/settings/platform";
import { afterCommit } from "@/lib/tenant/context";
import { webhookBody, type WebhookEvent } from "./webhook-body";

/**
 * Posts an event to the workspace's webhook, if it has one. Best-effort: a slow
 * or failing webhook never breaks what it reports. Requests go there only where
 * the workspace turned that on, because they name people.
 */
export async function postWebhook(e: WebhookEvent): Promise<void> {
  try {
    const url = await resolvedNotificationWebhookUrl();
    if (!url) return;
    const s = await getPlatformSettings();
    if ((e.event === "access_request" || e.event === "moderation_request" || e.event === "unusual_access" || e.event === "access_not_recognized") && s.webhookAccessRequests !== true) return;
    const body = JSON.stringify(webhookBody(s.notificationWebhookFormat, url, e, new Date()));
    // The workspace's own URL: guarded on Cloud (lib/net/guarded-fetch).
    await afterCommit(() => tenantFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, timeoutMs: 5000 }));
  } catch {
    // Best-effort.
  }
}
