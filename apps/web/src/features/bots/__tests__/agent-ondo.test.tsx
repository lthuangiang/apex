// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import messages from "../../../../messages/en.json";
import { AgentPage } from "../components/agent-page";

// #678 (bản phác docs/mockups/ondo-team 04): nhãn "Ondo Perps" cạnh tên bot và ô Rewards "Not available" (quy tắc 1.8) trên
// Trading Agent cho bot Ondo; bot SoDEX không đổi gì. API giả.

const BOT_ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-12-08T10:00:00.000Z";

const state = vi.hoisted(
  (): {
    bot: Record<string, unknown>;
    config: Record<string, unknown>;
    posts: { path: string; body: unknown }[];
    missing: boolean;
  } => ({ bot: {}, config: {}, posts: [], missing: false }),
);

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => `/agent/${BOT_ID}`,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMe: () => ({ data: { role: "user", timezone: "UTC" } }),
  useNotifications: () => ({ data: undefined }),
  useFeatures: () => ({ data: undefined }),
  useTwoFactorNeeded: () => false,
}));
vi.mock("@/components/workspace-shell", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  WorkspaceShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/not-connected", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSodexMissing: () => state.missing,
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...real,
    api: (
      method: string,
      path: string,
      schema: z.ZodType,
      opts?: { body?: unknown; idempotencyKey?: string },
    ) => {
      const p = new URL(path, "http://x").pathname;
      if (method === "POST" && p === `/api/v1/bots/${BOT_ID}/actions/stop`) {
        state.posts.push({ path: p, body: opts?.body });
        return Promise.resolve(schema.parse({ ...state.bot, state: "stopping" }));
      }
      if (p === "/api/v1/bots") return Promise.resolve(schema.parse({ items: [state.bot] }));
      if (p === `/api/v1/bots/${BOT_ID}`)
        return Promise.resolve(
          schema.parse({
            bot: state.bot,
            versions: [
              {
                id: "44444444-4444-4444-8444-444444444444",
                version: 1,
                config: state.config,
                paramSource: "manual",
                status: "active",
                appliedAt: NOW,
                createdAt: NOW,
              },
            ],
            events: [],
            openOrders: 0,
            serverTime: NOW,
            recentErrors: [],
          }),
        );
      return Promise.reject(new real.ApiError("NOT_FOUND", 404));
    },
  };
});

const bot = (venue: "sodex" | "ondo", strategy = "volume_farm") => ({
  id: BOT_ID,
  name: "Volume Builder DRAM",
  strategy,
  market: "DRAM-USD.P",
  engine: "perps",
  state: "running",
  reasonCode: null,
  needsAttention: false,
  activeVersion: 1,
  netPnl: null,
  venue,
  createdAt: NOW,
  updatedAt: NOW,
});

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        {ui}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe = () => undefined;
    unobserve = () => undefined;
    disconnect = () => undefined;
  };
  window.matchMedia = (query: string) =>
    Object.assign(new EventTarget(), {
      matches: false,
      media: query,
      onchange: null,
    }) as unknown as MediaQueryList;
  state.config = {};
  state.posts = [];
  state.missing = false;
});
afterEach(() => {
  cleanup();
});

describe("Trading Agent for an Ondo Perps bot (#678)", () => {
  it("shows the Ondo Perps badge and Rewards: Not available", async () => {
    state.bot = bot("ondo");
    wrap(<AgentPage botId={BOT_ID} />);
    const title = await screen.findByRole(
      "heading",
      { name: /Volume Builder DRAM/ },
      { timeout: 10_000 },
    );
    expect(within(title).getByText("Ondo Perps")).toBeInTheDocument();
    const rewards = screen.getByText("Rewards").closest("div") as HTMLElement;
    expect(within(rewards).getByText("Not available")).toBeInTheDocument();
    expect(within(rewards).getByText("check on Ondo Perps")).toBeInTheDocument();
  });

  it("a SoDEX bot has no badge and no Rewards tile", async () => {
    state.bot = bot("sodex");
    wrap(<AgentPage botId={BOT_ID} />);
    const title = await screen.findByRole(
      "heading",
      { name: /Volume Builder DRAM/ },
      { timeout: 10_000 },
    );
    expect(within(title).queryByText("SoDEX")).toBeNull();
    expect(screen.queryByText("check on Ondo Perps")).toBeNull();
  });
});

// Follow-up #678: không còn chữ SoDEX ở trang của bot Ondo; bot SoDEX giữ nguyên câu chữ.
describe("Trading Agent copy and cards for an Ondo Perps bot (#678 follow-up)", () => {
  const open = async () =>
    screen.findByRole("heading", { name: /Volume Builder DRAM/ }, { timeout: 10_000 });

  it("Ondo bot: no SoDEX banner, no SoDEX order book, Ondo wording on Fills and Stop", async () => {
    state.bot = bot("ondo", "volume_maker");
    state.missing = true;
    wrap(<AgentPage botId={BOT_ID} />);
    await open();
    expect(screen.queryByText(messages.common.notConnected.title)).toBeNull();
    expect(screen.queryByRole("heading", { name: messages.agent.quotes.title })).toBeNull();
    expect(screen.getByText(messages.agent.fills.subtitleOndo)).toBeInTheDocument();
    expect(screen.queryByText(messages.agent.fills.subtitle)).toBeNull();
    expect(screen.getByText(messages.agent.stopBodyOndo)).toBeInTheDocument();
    expect(screen.queryByText(/on SoDEX/)).toBeNull();
  });

  it("SoDEX bot: banner, Live quotes and SoDEX wording stay as before", async () => {
    state.bot = bot("sodex", "volume_maker");
    state.missing = true;
    wrap(<AgentPage botId={BOT_ID} />);
    await open();
    expect(screen.getByText(messages.common.notConnected.title)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: messages.agent.quotes.title })).toBeInTheDocument();
    expect(
      screen.getByText("Every fill of this bot as recorded from SoDEX, newest first."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Cancels its open orders on SoDEX. Your assets stay in your account; nothing is sold.",
      ),
    ).toBeInTheDocument();
  });
});
