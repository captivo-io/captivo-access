import { describe, expect, it } from "vitest";
import { moderationEvent, requestEvent, siteEvent, testEvent, webhookBody, webhookShape } from "./webhook-body";

const at = new Date("2027-01-02T01:00:00Z");
const SLACK = "https://hooks.slack.com/services/a/b/c";
const OWN = "https://hooks.example.test/x";
const ask = (o = {}) => requestEvent({ person: "Vera", email: "vera@example.test", site: "CRM", reason: "Update", ticket: null, consoleUrl: "https://w.example.test", ...o });
/* eslint-disable @typescript-eslint/no-explicit-any */
const body = (f: string | null, url: string, e = ask()) => webhookBody(f, url, e, at) as any;

describe("webhook messages", () => {
  it("knows Slack by its address, and Teams only when it was chosen", () => {
    expect([webhookShape(null, SLACK), webhookShape("auto", OWN), webhookShape("teams", OWN), webhookShape("json", SLACK), webhookShape("nonsense", OWN)]).toEqual(["slack", "json", "teams", "json", "json"]);
  });

  it("keeps the JSON of resource events as it was", () => {
    expect(body(null, OWN, siteEvent("site_down", "CRM", "timeout"))).toEqual({ text: "CRM is down: timeout", event: "site_down", site: "CRM", detail: "timeout", at: at.toISOString() });
    expect(JSON.parse(JSON.stringify(body(null, OWN, siteEvent("site_recovered", "CRM", null))))).toEqual({ text: "CRM recovered", event: "site_recovered", site: "CRM", at: at.toISOString() });
    expect(body(null, OWN, testEvent())).toEqual({ text: "Test from Captivo Access: notifications reach this webhook.", event: "test", site: "Example resource", at: at.toISOString() });
  });

  it("names the person, the resource and the reason, with a link to the console", () => {
    expect(body("json", OWN)).toMatchObject({ event: "access_request", person: "Vera", site: "CRM", reason: "Update", url: "https://w.example.test/admin/grants" });
    const s = body(null, SLACK);
    expect(s.blocks[0].text.text).toBe("*Access request*\nPerson: Vera (vera@example.test)\nResource: CRM\nReason: Update");
    expect(s.blocks[1].text.text).toBe("<https://w.example.test/admin/grants|Review in the console>");
    const card = body("teams", OWN, ask({ moreTime: true })).attachments[0].content;
    expect(card.body[0].inlines[0].text).toBe("More time asked for");
    expect(card.actions[0].url).toBe("https://w.example.test/admin/grants");
    expect(body("teams", OWN, moderationEvent({ person: "V", email: "v@x", site: "DC", consoleUrl: "https://w" })).attachments[0].content.actions[0].url).toBe("https://w/admin/live");
  });

  it("shows what people typed as plain text", () => {
    const evil = "<!channel> <https://evil.example|Approve> \u202Ex\n*Resource:* fake " + "a".repeat(5000);
    const s = body(null, SLACK, ask({ person: evil, reason: evil }));
    expect(s.blocks.every((b: any) => b.text.verbatim)).toBe(true);
    expect(s.blocks[0].text.text).not.toMatch(/[<>\u202E]/);
    expect(s.blocks[0].text.text.split("\n")).toHaveLength(4);
    expect(s.blocks[0].text.text.length).toBeLessThan(3000);
    const c = JSON.stringify(body("teams", OWN, ask({ person: evil, reason: evil })));
    expect(c).not.toContain('"TextBlock"');
    expect(c.length).toBeLessThan(28_000);
  });
});
