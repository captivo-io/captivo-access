import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

import { PlanView } from "./plan-view";
import { PlanBadge } from "@/app/(app)/_shell/plan-badge";

const free = { plan: "free" as const, workspaceName: "Acme", capabilities: ["Session recording"] };

describe("Your plan", () => {
  it("shows an admin the bars, the 80% state and the way to Pro", () => {
    const html = renderToStaticMarkup(<PlanView data={{ ...free, usage: { rows: [
      { key: "maxConnectors", label: "Connectors", used: 1, max: 1 },
      { key: "maxSites", label: "Resources", used: 4, max: 5 },
    ], retentionDays: null } }} />);
    expect(html).toContain("Connectors: 1 of 1 used");
    expect(html).toContain("Limit reached");
    expect(html).toContain("Near the limit");
    expect(html).toContain("width:80%");
    expect(html).toContain("What Pro unlocks");
    expect(html).toContain("mailto:support@captivo.io");
    expect(html).toContain("Session recording");
  });

  it("shows anyone else the plan and no number", () => {
    const html = renderToStaticMarkup(<PlanView data={{ ...free, usage: null }} />);
    expect(html).toContain("Free plan");
    expect(html).toContain("admins can see usage");
    expect(html).not.toMatch(/\d+ \/ \d+/);
    expect(html).not.toContain("role=\"meter\"");
  });

  it("does not call a paid plan unlimited where it is capped", () => {
    const html = renderToStaticMarkup(<PlanView data={{ plan: "enterprise", workspaceName: "Acme", capabilities: [], usage: { rows: [
      { key: "maxSites", label: "Resources", used: 10, max: 50 },
    ], retentionDays: 90 } }} />);
    expect(html).toContain("10 / 50");
    expect(html).toContain("up to 90 days");
    expect(html).not.toContain("What Pro unlocks");
    expect(html).toContain("Terms are as agreed with Captivo.");
  });
});

describe("the badge", () => {
  it("links to the page and names the dot", () => {
    const html = renderToStaticMarkup(<PlanBadge plan="free" dot="warn" />);
    expect(html).toContain('href="/admin/plan"');
    expect(html).toContain("Your plan: Free — usage near a limit");
    expect(html).toContain("plan-dot warn");
    expect(renderToStaticMarkup(<PlanBadge plan="pro" dot={null} />)).not.toContain("plan-dot");
  });

  it("sits beside the product header button, not inside it, in both layouts", () => {
    const nav = readFileSync(path.join(__dirname, "..", "..", "_shell", "sidebar.tsx"), "utf-8");
    expect(nav.indexOf("<PlanBadge")).toBeGreaterThan(nav.indexOf("</button>"));
    for (const l of [["..", "..", "layout.tsx"], ["..", "..", "..", "(portal)", "layout.tsx"]]) {
      expect(readFileSync(path.join(__dirname, ...l), "utf-8")).toMatch(/planBadge=\{planBadge\}/);
    }
  });
});
