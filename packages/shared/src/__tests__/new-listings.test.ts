import { describe, expect, it } from "vitest";

import {
  formatListingUsd,
  newListingAction,
  newListingActionPath,
  newListingCompany,
  newListingDataSchema,
  newListingWhat,
} from "../api/new-listings";
import { groupOf, NOTIFICATION_DEFAULTS } from "../api/notifications";

// #618 (DEC-411): hàm thuần của radar tài sản mới.

describe("new listings", () => {
  it("kind → what / action / company", () => {
    expect(newListingWhat("spot", "vAVGO_vUSDC")).toBe("spot_stock");
    expect(newListingAction("spot", "vAVGO_vUSDC")).toBe("add_to_index");
    expect(newListingCompany("spot", "vAVGO_vUSDC")).toBe("Broadcom");
    expect(newListingWhat("spot", "vLTC_vUSDC")).toBe("spot");
    expect(newListingAction("spot", "vLTC_vUSDC")).toBe("start_bot");
    expect(newListingCompany("perps", "ANT-USD")).toBe("Anthropic");
    expect(newListingCompany("perps", "BTC-USD")).toBeNull();
    expect(newListingAction("perps", "BTC-USD")).toBe("start_bot");
    expect(newListingAction("fund", "fund-a")).toBe("invest");
  });

  it("action paths", () => {
    expect(newListingActionPath("spot", "vAVGO_vUSDC")).toEqual({
      action: "add_to_index",
      path: "/stock-index",
    });
    expect(newListingActionPath("perps", "ANT-USD").path).toBe(
      "/bots?tab=catalog&market=ANT-USD&engine=perps",
    );
    expect(newListingActionPath("fund", "f").path).toBeNull();
  });

  it("order book USD: 2 decimals, cut not rounded up, commas; not a number → null", () => {
    expect(formatListingUsd("4200")).toBe("4,200.00");
    expect(formatListingUsd("1234567.999")).toBe("1,234,567.99");
    expect(formatListingUsd("0.5")).toBe("0.50");
    expect(formatListingUsd("abc")).toBeNull();
  });

  it("payload schema and group defaults (in-app on, Telegram on, email off)", () => {
    expect(
      newListingDataSchema.safeParse({
        kind: "fund",
        symbol: "f",
        name: null,
        maxLeverage: null,
        depth: null,
        listedAt: "2026-11-29T08:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(groupOf("new_listing")).toBe("newListings");
    expect(NOTIFICATION_DEFAULTS.newListings).toEqual({
      in_app: true,
      email: false,
      telegram: true,
    });
  });
});
