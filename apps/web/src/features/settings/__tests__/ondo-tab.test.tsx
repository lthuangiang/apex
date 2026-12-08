// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { OndoKeyView } from "@drift/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { ApiError } from "../../../lib/api";
import { OndoTab } from "../components/ondo-tab";
import { SettingsPage } from "../components/settings-page";

// Settings › Ondo Perps (DEC-421, #678; bản phác docs/mockups/ondo-team 01, 02). API giả; Key ID / Secret là chuỗi giả
// đúng định dạng, không phải key thật.

const AXE = {
  runOnly: {
    type: "tag" as const,
    values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
  },
};

// Radix RadioGroup (SegmentedControl) đo kích thước bằng ResizeObserver; jsdom không có.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  },
);

const FAKE_KEY_ID = "ondoKeyId_testOnlyKey4f2a";
const FAKE_SECRET = "ondoApiSecret_testOnlyNotARealSecret";

interface Call {
  method: string;
  path: string;
  body: unknown;
  idempotencyKey: string | undefined;
}

const st = vi.hoisted(() => ({
  keys: [] as OndoKeyView[],
  calls: [] as Call[],
  /** Kết quả của request ghi kế tiếp: hàm trả giá trị hoặc ném lỗi. */
  write: null as null | ((call: Call) => unknown),
  ondoTeam: false,
  tab: null as string | null,
  bots: [] as unknown[],
}));

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/api")>("../../../lib/api");
  return {
    ...actual,
    api: (
      method: string,
      path: string,
      _schema: unknown,
      options: { body?: unknown; idempotencyKey?: string } = {},
    ) => {
      const call = { method, path, body: options.body, idempotencyKey: options.idempotencyKey };
      st.calls.push(call);
      if (method === "GET" && path === "/api/v1/bots") return Promise.resolve({ items: st.bots });
      if (method === "GET") return Promise.resolve({ keys: st.keys });
      try {
        return Promise.resolve(st.write?.(call) ?? null);
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
});
vi.mock("@/lib/queries", () => ({
  useMe: () => ({ data: { role: st.ondoTeam ? "team" : "user" } }),
  useFeatures: () => ({ data: { ondoTeam: st.ondoTeam } }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => ({ get: () => st.tab }),
}));
vi.mock("@/components/workspace-shell", () => ({
  WorkspaceShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/workspace", () => ({
  PageHead: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("../components/sodex-access-tab", () => ({ SodexAccessTab: () => <p>SoDEX panel</p> }));
vi.mock("../components/security-tab", () => ({ SecurityTab: () => null }));
vi.mock("../components/notifications-tab", () => ({ NotificationsTab: () => null }));
vi.mock("../components/profile-tabs", () => ({
  ProfileTab: () => null,
  TradingDefaultsTab: () => null,
}));
vi.mock("@/features/oauth", () => ({ ConnectedApps: () => null }));

const view = (over: Partial<OndoKeyView> = {}): OndoKeyView => ({
  environment: "mainnet",
  last4: "4f2a",
  scopes: ["trade"],
  whitelistedIps: ["192.0.2.10"],
  connectedAt: "2026-12-08T03:00:00.000Z",
  ...over,
});

const wrap = (node: ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        {node}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

const showTab = () =>
  wrap(
    <main>
      <OndoTab />
    </main>,
  );

const secretInput = () => screen.getByLabelText("Secret");

function fill() {
  fireEvent.change(screen.getByLabelText("Key ID"), { target: { value: FAKE_KEY_ID } });
  fireEvent.change(secretInput(), { target: { value: FAKE_SECRET } });
}

beforeEach(() => {
  st.keys = [];
  st.calls = [];
  st.write = null;
  st.ondoTeam = false;
  st.tab = null;
  st.bots = [];
});
afterEach(() => {
  cleanup();
});

describe("Settings tabs: Ondo Perps visibility", () => {
  it("hides the tab when the flag is off or the user is not team", () => {
    st.tab = "ondo";
    wrap(<SettingsPage />);
    expect(screen.queryByRole("tab", { name: /Ondo Perps/ })).not.toBeInTheDocument();
    // `?tab=ondo` without access falls back to SoDEX access.
    expect(screen.getByText("SoDEX panel")).toBeInTheDocument();
  });

  it("shows the tab with the Team pill for team while the flag is on", async () => {
    st.ondoTeam = true;
    wrap(<SettingsPage />);
    const tab = screen.getByRole("tab", { name: "Ondo Perps Team" });
    fireEvent.click(tab);
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("Add your Ondo Perps API key")).toBeInTheDocument();
  });
});

describe("Settings › Ondo Perps", () => {
  it("no key: banner, Mainnet by default, masked secret, steps; no invented server IP", async () => {
    showTab();
    expect(await screen.findByText("Add your Ondo Perps API key")).toBeInTheDocument();
    expect(screen.getByText(/Ondo Perps is open to the DeskLabs team only/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Mainnet" })).toBeChecked();
    expect(secretInput()).toHaveAttribute("type", "password");
    expect(secretInput()).toHaveAttribute("autocomplete", "new-password");
    expect(screen.getByLabelText("Key ID")).toHaveAttribute("autocomplete", "off");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(secretInput()).toHaveAttribute("type", "text");
    expect(screen.getByText("How to make the key on Ondo Perps")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    const r = await axe.run(document.body, AXE);
    expect(r.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });

  it("saves the key: posts once with an Idempotency-Key, then shows ••last4 from the backend", async () => {
    showTab();
    await screen.findByText("Add your Ondo Perps API key");
    st.write = () => {
      st.keys = [view()];
      return view();
    };
    fill();
    fireEvent.click(screen.getByRole("button", { name: "Check and save key" }));
    expect(await screen.findByText("••4f2a")).toBeInTheDocument();
    const posts = st.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({
      environment: "mainnet",
      keyId: FAKE_KEY_ID,
      secret: FAKE_SECRET,
    });
    expect(posts[0]?.idempotencyKey).toEqual(expect.any(String));
    expect(document.body.innerHTML).not.toContain(FAKE_SECRET);
    expect(screen.getByText("Locked to DeskLabs")).toBeInTheDocument();
    expect(screen.getByText("✕ Withdraw or transfer")).toBeInTheDocument();
    // Không có "Last used", thẻ phí hay số 0.019% bịa ra (quy tắc 8).
    expect(screen.queryByText("Last used")).not.toBeInTheDocument();
    expect(screen.queryByText(/0\.019%/)).not.toBeInTheDocument();
  });

  it("scope refused: red alert from the mockup and the secret field is cleared", async () => {
    showTab();
    await screen.findByText("Add your Ondo Perps API key");
    st.write = () => {
      throw new ApiError("ONDO_KEY_SCOPE_INVALID", 422, { reason: "transfer_scope" });
    };
    fill();
    fireEvent.click(screen.getByRole("button", { name: "Check and save key" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "This key can transfer funds, so DeskLabs refused it. We didn’t keep it. Delete it on Ondo Perps too, then make a new key with Trade only.",
    );
    expect(secretInput()).toHaveValue("");
    expect(screen.getByRole("button", { name: "Check and save key" })).toBeEnabled();
  });

  it.each([
    [new ApiError("ONDO_KEY_SCOPE_INVALID", 422, { reason: "key_not_listed" }), /didn’t list/],
    [new ApiError("STATE_CONFLICT", 409, { reason: "key_exists" }), /Mainnet key is already/],
    [new ApiError("ONDO_REJECTED", 422), /Ondo Perps refused this key/],
  ])("maps %s to its own alert", async (error, text) => {
    showTab();
    await screen.findByText("Add your Ondo Perps API key");
    st.write = () => {
      throw error;
    };
    fill();
    fireEvent.click(screen.getByRole("button", { name: "Check and save key" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(secretInput()).toHaveValue("");
  });

  it("key service unavailable: reads the key back before showing the alert", async () => {
    showTab();
    await screen.findByText("Add your Ondo Perps API key");
    st.write = () => {
      throw new ApiError("ONDO_UNAVAILABLE", 502);
    };
    fill();
    const gets = () => st.calls.filter((c) => c.method === "GET").length;
    const before = gets();
    fireEvent.click(screen.getByRole("button", { name: "Check and save key" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The key service is unavailable.");
    expect(gets()).toBeGreaterThan(before);
  });

  it("a malformed key is not sent", async () => {
    showTab();
    await screen.findByText("Add your Ondo Perps API key");
    fireEvent.change(screen.getByLabelText("Key ID"), { target: { value: "k_8f31c0a2" } });
    fireEvent.change(secretInput(), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Check and save key" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/start with “ondoKeyId_”/);
    expect(st.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("no whitelist ([]) shows the amber warning; not returned (null) shows Not available only", async () => {
    st.keys = [view({ whitelistedIps: [] })];
    showTab();
    expect(await screen.findByText("None")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/No IP whitelist on this key\./);
    cleanup();
    st.keys = [view({ whitelistedIps: null })];
    showTab();
    expect(await screen.findByText("Not available")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const r = await axe.run(document.body, AXE);
    expect(r.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });

  it("remove: confirm dialog, DELETE for that environment, then the add form again", async () => {
    st.keys = [view()];
    showTab();
    fireEvent.click(await screen.findByRole("button", { name: "Remove key…" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Remove the Mainnet Ondo Perps key?");
    expect(dialog).toHaveTextContent("Their open orders are cancelled by Ondo’s safety timer.");
    st.write = () => {
      st.keys = [];
      return null;
    };
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove key" }));
    expect(await screen.findByText("Add your Ondo Perps API key")).toBeInTheDocument();
    const del = st.calls.filter((c) => c.method === "DELETE");
    expect(del).toHaveLength(1);
    expect(del[0]?.body).toEqual({ environment: "mainnet" });
    expect(del[0]?.idempotencyKey).toEqual(expect.any(String));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("one key: offers the other environment, with only that one selectable", async () => {
    st.keys = [view()];
    showTab();
    fireEvent.click(await screen.findByRole("button", { name: "Add a Sandbox key" }));
    expect(screen.getByRole("radio", { name: "Sandbox" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Mainnet" })).toBeDisabled();
  });
});

describe("Ondo Perps bots card (#678, mockup ondo-team 02)", () => {
  const bot = (id: string, name: string, venue: string, state: string, market: string) => ({
    id,
    name,
    strategy: "volume_maker",
    market,
    engine: "perps",
    state,
    reasonCode: null,
    needsAttention: false,
    activeVersion: 1,
    netPnl: null,
    venue,
    createdAt: "2026-12-08T03:00:00.000Z",
    updatedAt: "2026-12-08T03:00:00.000Z",
  });

  it("lists only the user's Ondo bots, with market and status", async () => {
    st.keys = [view()];
    st.bots = [
      bot("11111111-1111-4111-8111-111111111111", "Market Making", "ondo", "running", "DRAM-USD.P"),
      bot("21111111-1111-4111-8111-111111111111", "SoDEX MM", "sodex", "running", "ETH-USD"),
      bot("31111111-1111-4111-8111-111111111111", "Old", "ondo", "archived", "NVDA-USD.P"),
    ];
    showTab();
    const card = await screen.findByRole("region", { name: "Ondo Perps bots" });
    expect(await within(card).findByText("DRAM-USD.P")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Market Making" })).toHaveAttribute(
      "href",
      "/agent/11111111-1111-4111-8111-111111111111",
    );
    expect(within(card).queryByText("SoDEX MM")).toBeNull();
    expect(within(card).queryByText("Old")).toBeNull();
    expect(
      within(card).getByText(
        "One team bot per Ondo market, so team accounts never trade with each other.",
      ),
    ).toBeInTheDocument();
  });

  it("says so when there are no Ondo bots, and is absent before a key is saved", async () => {
    st.keys = [view()];
    showTab();
    expect(await screen.findByText("No Ondo Perps bots yet.")).toBeInTheDocument();
    cleanup();
    st.keys = [];
    showTab();
    await screen.findByLabelText("Key ID");
    expect(screen.queryByRole("region", { name: "Ondo Perps bots" })).toBeNull();
  });
});
