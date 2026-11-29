import type { NewListingKind } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { parseNewListingsInterval } from "../src/new-listings/interval";
import { planListings, type KnownListing, type LiveAsset } from "../src/new-listings/plan";

// #618 (DEC-411): phần thuần của radar tài sản mới.

const now = new Date("2026-11-29T08:00:00Z");

const market = (kind: "spot" | "perps", symbol: string, trading = true): LiveAsset => ({
  kind,
  symbol,
  name: null,
  status: trading ? "TRADING" : "HALT",
  trading,
  maxLeverage: kind === "perps" ? 10 : null,
});
const fund = (fundId: string, name = "Sample Fund"): LiveAsset => ({
  kind: "fund",
  symbol: fundId,
  name,
  status: "live",
  trading: true,
  maxLeverage: null,
});
const known = (over: Partial<KnownListing> & { key: string; kind: string }): KnownListing => ({
  name: null,
  status: "TRADING",
  maxLeverage: null,
  baseline: true,
  firstSeenTradingAt: null,
  notifiedAt: null,
  present: true,
  ...over,
});
const live = (entries: [NewListingKind, LiveAsset[]][]) => new Map(entries);

describe("planListings", () => {
  it("first pass of a kind only records a baseline", () => {
    const p = planListings({
      known: [],
      live: live([
        ["spot", [market("spot", "vNVDA_vUSDC"), market("spot", "vAAPL_vUSDC", false)]],
        ["fund", [fund("f1")]],
      ]),
      now,
    });
    expect(p.baselined.sort()).toEqual(["fund", "spot"]);
    expect(p.notices).toEqual([]);
    expect(p.inserts.every((r) => r.baseline && r.firstSeenTradingAt === null)).toBe(true);
    expect(p.inserts.map((r) => r.key).sort()).toEqual([
      "fund:f1",
      "spot:vAAPL_vUSDC",
      "spot:vNVDA_vUSDC",
    ]);
  });

  it("an empty list never becomes a baseline", () => {
    const p = planListings({ known: [], live: live([["perps", []]]), now });
    expect(p.baselined).toEqual([]);
    expect(p.inserts).toEqual([]);
  });

  it("a new trading market is listed now and gets exactly one notice", () => {
    const p = planListings({
      known: [known({ key: "spot:vNVDA_vUSDC", kind: "spot" })],
      live: live([["spot", [market("spot", "vNVDA_vUSDC"), market("spot", "vAVGO_vUSDC")]]]),
      now,
    });
    expect(p.notices.map((n) => n.key)).toEqual(["spot:vAVGO_vUSDC"]);
    expect(p.inserts).toEqual([
      expect.objectContaining({
        key: "spot:vAVGO_vUSDC",
        baseline: false,
        firstSeenAt: now,
        firstSeenTradingAt: now,
      }),
    ]);
    expect(p.seen).toEqual(["spot:vNVDA_vUSDC"]);
  });

  it("a new HALT market is recorded without Listed; Listed is set when it starts TRADING", () => {
    const first = planListings({
      known: [known({ key: "perps:BTC-USD", kind: "perps" })],
      live: live([["perps", [market("perps", "BTC-USD"), market("perps", "ANT-USD", false)]]]),
      now,
    });
    expect(first.notices).toEqual([]);
    expect(first.inserts).toEqual([
      expect.objectContaining({ key: "perps:ANT-USD", firstSeenTradingAt: null, baseline: false }),
    ]);
    const later = new Date("2026-11-30T14:30:00Z");
    const second = planListings({
      known: [
        known({ key: "perps:BTC-USD", kind: "perps" }),
        known({
          key: "perps:ANT-USD",
          kind: "perps",
          status: "HALT",
          baseline: false,
          maxLeverage: 10,
        }),
      ],
      live: live([["perps", [market("perps", "BTC-USD"), market("perps", "ANT-USD")]]]),
      now: later,
    });
    expect(second.notices).toEqual([
      expect.objectContaining({ key: "perps:ANT-USD", listedAt: later }),
    ]);
    expect(second.updates).toContainEqual({
      key: "perps:ANT-USD",
      set: { status: "TRADING", firstSeenTradingAt: later },
    });
  });

  it("baseline markets that go HALT then TRADING are never reported", () => {
    const p = planListings({
      known: [known({ key: "spot:vNVDA_vUSDC", kind: "spot", status: "HALT" })],
      live: live([["spot", [market("spot", "vNVDA_vUSDC")]]]),
      now,
    });
    expect(p.notices).toEqual([]);
    expect(p.updates).toEqual([{ key: "spot:vNVDA_vUSDC", set: { status: "TRADING" } }]);
  });

  it("an asset already reported is not reported again (dedupe)", () => {
    const p = planListings({
      known: [
        known({
          key: "spot:vAVGO_vUSDC",
          kind: "spot",
          status: "HALT",
          baseline: false,
          firstSeenTradingAt: new Date("2026-11-20T00:00:00Z"),
          notifiedAt: new Date("2026-11-20T00:00:00Z"),
        }),
      ],
      live: live([["spot", [market("spot", "vAVGO_vUSDC")]]]),
      now,
    });
    expect(p.notices).toEqual([]);
  });

  it("a new Wealth fund is listed when first seen", () => {
    const p = planListings({
      known: [known({ key: "fund:f1", kind: "fund", status: "live", name: "Sample Fund" })],
      live: live([["fund", [fund("f1"), fund("f2", "New Fund")]]]),
      now,
    });
    expect(p.notices).toEqual([
      expect.objectContaining({
        key: "fund:f2",
        asset: expect.objectContaining({ name: "New Fund" }),
      }),
    ]);
  });

  it("kinds not read this pass are left alone; missing assets are marked not present", () => {
    const p = planListings({
      known: [
        known({ key: "spot:vX_vUSDC", kind: "spot" }),
        known({ key: "perps:GONE-USD", kind: "perps", maxLeverage: 10 }),
        known({ key: "perps:BTC-USD", kind: "perps", maxLeverage: 10 }),
      ],
      live: live([["perps", [market("perps", "BTC-USD")]]]),
      now,
    });
    expect(p.updates).toEqual([{ key: "perps:GONE-USD", set: { present: false } }]);
    expect(p.inserts).toEqual([]);
  });

  it("too many new assets at once is a flood (recorded, no notices sent)", () => {
    const many = Array.from({ length: 4 }, (_, i) => market("perps", `N${String(i)}-USD`));
    const p = planListings({
      known: [known({ key: "perps:BTC-USD", kind: "perps", maxLeverage: 10 })],
      live: live([["perps", [market("perps", "BTC-USD"), ...many]]]),
      now,
      maxPerTick: 3,
    });
    expect(p.flood).toBe(true);
    expect(p.notices).toHaveLength(4);
    expect(p.inserts).toHaveLength(4);
  });
});

describe("parseNewListingsInterval", () => {
  it("defaults to 15 and accepts 5–60", () => {
    expect(parseNewListingsInterval(undefined)).toEqual({ minutes: 15, invalid: null });
    expect(parseNewListingsInterval(" 10 ")).toEqual({ minutes: 10, invalid: null });
    expect(parseNewListingsInterval("2")).toEqual({ minutes: 15, invalid: { received: "2" } });
    expect(parseNewListingsInterval("abc").minutes).toBe(15);
  });
});
