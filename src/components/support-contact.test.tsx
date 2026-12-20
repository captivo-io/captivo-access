import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SupportContact } from "./support-contact";

const URL = "https://id.example.test/account/support/new?product=ACCESS";

describe("SupportContact", () => {
  it("offers the support desk first and keeps the e-mail address beside it", () => {
    const html = renderToStaticMarkup(<SupportContact url={URL} email="support@captivo.io" />);
    expect(html).toContain(`<a href="${URL.replace("&", "&amp;")}">open a support request</a>`);
    expect(html).toContain('or write to <a href="mailto:support@captivo.io">support@captivo.io</a>');
  });

  it("is the e-mail address alone without a support desk", () => {
    const html = renderToStaticMarkup(<SupportContact url={null} email="support@captivo.io" />);
    expect(html).toBe('write to <a href="mailto:support@captivo.io">support@captivo.io</a>');
  });
});
