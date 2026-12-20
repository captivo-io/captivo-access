// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { EditGrantBody } from "../edit-grant-dialog";
import { TimezoneProvider } from "@/app/(app)/_shell/timezone-context";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const schedule = { timezone: "Europe/Istanbul", days: [1, 2, 3], start: "08:00", end: "17:00" };
const future = new Date(Date.now() + 3 * 86_400_000).toISOString();
const past = new Date(Date.now() - 3 * 86_400_000).toISOString();

async function mount(props: Partial<Parameters<typeof EditGrantBody>[0]>) {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<EditGrantBody id="g1" endsAt={null} note={null} onDone={() => {}} onClose={() => {}} {...props} />));
  return root;
}

describe("edit grant dialog", () => {
  beforeEach(() => { document.body.innerHTML = "<div id=root></div>"; });

  it("offers the start only while the grant has not started", async () => {
    await mount({ startsAt: future });
    expect(document.body.textContent).toContain("Start");
    expect(document.querySelectorAll('input[type="datetime-local"]').length).toBe(2);
    document.body.innerHTML = "<div id=root></div>";
    await mount({ startsAt: past });
    expect(document.querySelectorAll('input[type="datetime-local"]').length).toBe(1);
  });

  it("shows the recurring hours the grant has and sends them with a save", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    await mount({ schedule });
    expect((document.querySelector('[aria-label="From"]') as HTMLInputElement).value).toBe("08:00");
    await act(async () => { (document.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.schedule).toEqual(schedule);
  });

  it("clears the recurring hours when the switch is turned off", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    await mount({ schedule });
    await act(async () => (document.querySelector('[aria-label="Recurring hours"]') as HTMLButtonElement).click());
    await act(async () => { (document.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.schedule).toBeNull();
  });

  it("keeps new recurring hours in the organisation's zone, not the viewer's own", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(
      <TimezoneProvider tz="America/New_York" orgTz="Europe/Istanbul">
        <EditGrantBody id="g1" endsAt={null} note={null} onDone={() => {}} onClose={() => {}} />
      </TimezoneProvider>,
    ));
    await act(async () => (document.querySelector('[aria-label="Recurring hours"]') as HTMLButtonElement).click());
    expect((document.querySelector('[aria-label="Time zone of the hours"]') as HTMLSelectElement).value).toBe("Europe/Istanbul");
    await act(async () => { (document.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.schedule.timezone).toBe("Europe/Istanbul");
  });
});
