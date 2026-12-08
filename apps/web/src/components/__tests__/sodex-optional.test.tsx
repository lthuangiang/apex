// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import messages from "../../../messages/en.json";
import { PageHead } from "../workspace";
import { WorkspaceShell } from "../workspace-shell";

// #678: trang của bot Ondo Perps không hiện chip "SoDEX not connected" (desktop và mobile). Trang khác không đổi.

const conn = vi.hoisted((): { status: "connected" | "disconnected" } => ({
  status: "disconnected",
}));

vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: () => Promise.resolve({ items: [] }),
}));
vi.mock("@/lib/queries", () => ({
  NOTIFICATIONS_KEY: ["notifications"],
  useFeatures: () => ({ data: { aiDesk: true } }),
  useMe: () => ({ data: undefined }),
  useSodexConnection: () => ({
    data: {
      connection: {
        address: "0x0000000000000000000000000000000000000001",
        sodexAccountId: "1",
        status: conn.status,
        apiKey: null,
        builderFee: null,
      },
    },
    isSuccess: true,
    dataUpdatedAt: Date.now(),
  }),
  useNotifications: () => ({ data: undefined }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("../sign-out", () => ({ SignOutButton: () => null }));

function show(sodexOptional: boolean) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <WorkspaceShell current="agent" isTeam={false}>
          <PageHead title="Trading Agent" subtitle="page" sodexOptional={sodexOptional} />
        </WorkspaceShell>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  conn.status = "disconnected";
});

describe("SoDEX status chip on an Ondo Perps bot page (#678)", () => {
  it("is hidden while SoDEX is not connected", () => {
    show(true);
    expect(screen.queryByText("SoDEX not connected")).toBeNull();
  });

  it("still shows on other pages (desktop chip and mobile line)", () => {
    show(false);
    expect(screen.getAllByText("SoDEX not connected")).toHaveLength(2);
  });

  it("a connected SoDEX account still shows as connected", () => {
    conn.status = "connected";
    show(true);
    expect(screen.getByText("SoDEX connected")).toBeInTheDocument();
  });
});
