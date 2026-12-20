import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("./dismiss-setup", () => ({ DismissSetup: () => null }));

import { Onboarding } from "./onboarding";
import type { OnboardingView } from "@/lib/console/onboarding";

const view: OnboardingView = { show: true, done: [false, false, false], count: 0, current: 0, complete: false };
const URL = "https://id.example.test/account/support/new?product=ACCESS";

describe("setup footer support link", () => {
  it("leads to the support desk when Captivo ID is configured", () => {
    const html = renderToStaticMarkup(<Onboarding view={view} host="acme.example.test" supportUrl={URL} />);
    expect(html).toContain(`<a href="${URL}">Contact support</a>`);
    expect(html).not.toContain("mailto:support@captivo.io");
  });

  it("keeps the e-mail address without it (self-hosted)", () => {
    const html = renderToStaticMarkup(<Onboarding view={view} host="acme.example.test" />);
    expect(html).toContain('<a href="mailto:support@captivo.io">support@captivo.io</a>');
    expect(html).not.toContain("Contact support");
  });
});
