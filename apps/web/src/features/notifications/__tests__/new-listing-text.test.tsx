// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { targetOf, type NotificationItem } from "../model";
import { useNotificationText } from "../text";

// #618 (DEC-411): tin tài sản mới trong chuông: tên tài sản, loại, sổ lệnh lúc phát hiện nếu có (không ghi 0); mở bảng
// "New on SoDEX" trong US Market.

vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../lib/api")>();
  return { ...real, api: () => Promise.resolve({ items: [] }) };
});

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

const item = (type: NotificationItem["type"], data: Record<string, unknown>): NotificationItem => ({
  id: "00000000-0000-4000-8000-000000000001",
  type,
  data,
  createdAt: "2026-11-28T08:00:00.000Z",
  readAt: null,
});

describe("new listing bell entries", () => {
  const { result } = renderHook(() => useNotificationText(), { wrapper });
  const text = (n: NotificationItem) => result.current(n);
  const data = (over: Record<string, unknown> = {}) => ({
    kind: "spot",
    symbol: "vAVGO_vUSDC",
    name: "Broadcom",
    maxLeverage: null,
    depth: { bidsNotional: "4200", asksNotional: "3900.5" },
    listedAt: "2026-11-29T08:00:00.000Z",
    ...over,
  });

  it("spot stock: name, kind and the order book", () => {
    const t = text(item("new_listing", data()));
    expect(t.title).toBe("New on SoDEX: vAVGO (Broadcom)");
    expect(t.body).toBe("Spot stock · Order book, 10 levels: $4,200.00 / $3,900.50");
  });

  it("no order book: no depth part (never $0); fund uses its name", () => {
    const t = text(
      item("new_listing", data({ kind: "fund", symbol: "fund-b", name: "New Fund", depth: null })),
    );
    expect(t.title).toBe("New on SoDEX: New Fund");
    expect(t.body).toBe("Wealth fund");
  });

  it("bad payload: generic title", () => {
    expect(text(item("new_listing", { kind: "x" }))).toEqual({ title: "New on SoDEX", body: null });
  });

  it("opens the New on SoDEX table", () => {
    expect(targetOf(item("new_listing", data()), true)).toBe("/markets/us#new-on-sodex");
  });
});
