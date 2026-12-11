import { ReasonCode } from "@drift/shared";
import { describe, expect, it } from "vitest";

import {
  HEDGE_PRICE_FRESH_MS,
  HEDGE_VENUE_DOWN_MS,
  HEDGE_REST_MIN_FAILS,
  HEDGE_REST_PROBE_MS,
  hedgeRestFailing,
  hedgeRestFailingSince,
  noteHedgeRest,
  type HedgeRestTrack,
  chooseVenueSides,
  gapWaitLog,
  hedgeEntryGate,
  hedgePriceGapPct,
  hedgeVenueDown,
  hedgeVenueMarkets,
  venueDownActions,
  venueSideWhyText,
  type HedgeVenueHealth,
} from "../hedge/two-exchanges";

// S14.1 Hedge two_exchanges (DEC-439): phần thuần của chế độ hai sàn.

const NOW = 1_800_000_000_000;

describe("hedge two_exchanges markets", () => {
  it("maps each venue leg to its market only for two_exchanges", () => {
    expect(
      hedgeVenueMarkets({ mode: "two_exchanges", marketA: "ETH-USD", marketOndo: "ETH-USD.P" }),
    ).toEqual({ sodex: "ETH-USD", ondo: "ETH-USD.P" });
    expect(
      hedgeVenueMarkets({ mode: "one_exchange", marketA: "ETH-USD", marketOndo: undefined }),
    ).toBeNull();
    expect(
      hedgeVenueMarkets({ mode: "two_exchanges", marketA: "ETH-USD", marketOndo: undefined }),
    ).toBeNull();
  });
});

describe("hedge two_exchanges sides by price", () => {
  it("measures the gap against the lower price", () => {
    expect(hedgePriceGapPct("101", "100")?.toFixed()).toBe("1");
    expect(hedgePriceGapPct("100", "101")?.toFixed()).toBe("1");
    expect(hedgePriceGapPct("0", "100")).toBeNull();
  });

  it("shorts the exchange with the higher mid (mockup B: SoDEX higher by 0.6 bp)", () => {
    const s = chooseVenueSides({
      sodexMid: "1467.35",
      ondoMid: "1467.26",
      botId: "b1",
      round: 1,
    });
    expect(s).toEqual({ short: "sodex", long: "ondo", why: "price_higher", gapBp: "0.6" });
    expect(s && venueSideWhyText(s)).toBe("SoDEX price higher by 0.6 bp");
    expect(chooseVenueSides({ sodexMid: "99", ondoMid: "100", botId: "b1", round: 1 })).toEqual({
      short: "ondo",
      long: "sodex",
      why: "price_higher",
      gapBp: "101",
    });
  });

  it("flips a deterministic coin when prices are equal, and refuses bad prices", () => {
    const a = chooseVenueSides({ sodexMid: "100", ondoMid: "100", botId: "b1", round: 3 });
    const b = chooseVenueSides({ sodexMid: "100", ondoMid: "100", botId: "b1", round: 3 });
    expect(a).toEqual(b);
    expect(a?.why).toBe("price_tie");
    expect(a?.long).not.toBe(a?.short);
    expect(a && venueSideWhyText(a)).toBe("prices equal, random");
    const shorts = new Set(
      Array.from({ length: 20 }, (_, round) =>
        chooseVenueSides({ sodexMid: "1", ondoMid: "1", botId: "b1", round }),
      ).map((x) => x?.short),
    );
    expect(shorts).toEqual(new Set(["sodex", "ondo"]));
    expect(chooseVenueSides({ sodexMid: "0", ondoMid: "1", botId: "b1", round: 1 })).toBeNull();
  });
});

describe("hedge two_exchanges entry gate", () => {
  const fresh = (mid: string) => ({ mid, at: NOW - 1000 });

  it("lets a slice in when both prices are fresh and close", () => {
    const g = hedgeEntryGate({
      maxGapPct: "0.30",
      quotes: { sodex: fresh("1000"), ondo: fresh("1002") },
      now: NOW,
    });
    expect(g.ok).toBe(true);
  });

  it("waits on a missing or stale price", () => {
    expect(
      hedgeEntryGate({ maxGapPct: "0.30", quotes: { sodex: fresh("1000") }, now: NOW }),
    ).toEqual({ ok: false, wait: "missing", venue: "ondo" });
    expect(
      hedgeEntryGate({
        maxGapPct: "0.30",
        quotes: {
          sodex: { mid: "1000", at: NOW - HEDGE_PRICE_FRESH_MS - 1 },
          ondo: fresh("1000"),
        },
        now: NOW,
      }),
    ).toEqual({ ok: false, wait: "stale", venue: "sodex", ageMs: HEDGE_PRICE_FRESH_MS + 1 });
    expect(
      hedgeEntryGate({
        maxGapPct: "0.30",
        quotes: { sodex: { mid: "1000", at: NOW - HEDGE_PRICE_FRESH_MS }, ondo: fresh("1000") },
        now: NOW,
      }).ok,
    ).toBe(true);
  });

  it("waits when prices are more than maxGapPct apart (mockup E)", () => {
    const g = hedgeEntryGate({
      maxGapPct: "0.30",
      quotes: { sodex: fresh("1004.2"), ondo: fresh("1000") },
      now: NOW,
    });
    expect(g.ok).toBe(false);
    if (g.ok || g.wait !== "gap") throw new Error("expected a gap wait");
    expect(g.gapPct.toFixed()).toBe("0.42");
    expect(gapWaitLog(g.gapPct, "0.30")).toEqual({
      type: "log",
      decision: "Waiting: prices too far apart.",
      why: "SoDEX and Ondo Perps are 0.42% apart (limit 0.30%). Usually a stale price on one exchange. The next slice waits until they are closer.",
    });
    expect(
      hedgeEntryGate({
        maxGapPct: "0.30",
        quotes: { sodex: fresh("1003"), ondo: fresh("1000") },
        now: NOW,
      }).ok,
    ).toBe(true);
  });
});

describe("hedge two_exchanges venue down (DEC-439, Q4 / Q5)", () => {
  const ok: HedgeVenueHealth = { restFailingSince: null, priceAt: NOW - 1000 };
  const okOndo: HedgeVenueHealth = { ...ok, wsDownSince: null };
  const watchSince = NOW - 600_000;

  it("is quiet while both exchanges answer", () => {
    expect(hedgeVenueDown({ health: { sodex: ok, ondo: okOndo }, watchSince, now: NOW })).toBe(
      null,
    );
  });

  it("flags 30 s of failing REST calls, not less", () => {
    const failing = (ms: number): HedgeVenueHealth => ({ ...okOndo, restFailingSince: NOW - ms });
    expect(
      hedgeVenueDown({
        health: { sodex: ok, ondo: failing(HEDGE_VENUE_DOWN_MS - 1) },
        watchSince,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      hedgeVenueDown({
        health: { sodex: ok, ondo: failing(HEDGE_VENUE_DOWN_MS) },
        watchSince,
        now: NOW,
      }),
    ).toEqual({ venue: "ondo", cause: "rest", forMs: HEDGE_VENUE_DOWN_MS });
  });

  it("flags a price older than 30 s, counting from the watch start when there is no price yet", () => {
    expect(
      hedgeVenueDown({
        health: { sodex: { ...ok, priceAt: NOW - 31_000 }, ondo: okOndo },
        watchSince,
        now: NOW,
      }),
    ).toEqual({ venue: "sodex", cause: "price", forMs: 31_000 });
    expect(
      hedgeVenueDown({
        health: { sodex: { ...ok, priceAt: null }, ondo: okOndo },
        watchSince: NOW - 10_000,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      hedgeVenueDown({
        health: { sodex: { ...ok, priceAt: null }, ondo: okOndo },
        watchSince: NOW - 30_000,
        now: NOW,
      }),
    ).toEqual({ venue: "sodex", cause: "price", forMs: 30_000 });
  });

  it("flags the Ondo private WS only after 30 s without login (a reconnect is not a down exchange)", () => {
    const wsDown = (ms: number): HedgeVenueHealth => ({ ...okOndo, wsDownSince: NOW - ms });
    expect(
      hedgeVenueDown({
        health: { sodex: ok, ondo: wsDown(HEDGE_VENUE_DOWN_MS - 1) },
        watchSince,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      hedgeVenueDown({
        health: { sodex: ok, ondo: wsDown(HEDGE_VENUE_DOWN_MS) },
        watchSince,
        now: NOW,
      }),
    ).toEqual({ venue: "ondo", cause: "ws", forMs: HEDGE_VENUE_DOWN_MS });
  });

  it("pauses with HEDGE_VENUE_DOWN and Needs attention, never closing a leg (mockup E)", () => {
    const actions = venueDownActions({ venue: "ondo", cause: "price", forMs: 30_400 });
    expect(actions).toEqual([
      {
        type: "log",
        decision: "Paused: one exchange is not responding.",
        why: "No fresh Ondo Perps price for 30 s. No new slices. Open legs keep their stop loss and take profit on each exchange. The bot resumes when you press Resume.",
      },
      { type: "flag", needsAttention: true },
      { type: "pause", reason: ReasonCode.hedgeVenueDown },
    ]);
    expect(actions.some((a) => a.type === "place" || a.type === "stop")).toBe(false);
    // Câu theo nguyên nhân (#746): rest = không trả lời, price = không có giá mới, ws = mất kết nối lệnh trực tiếp.
    const why = (venue: "sodex" | "ondo", cause: "rest" | "price" | "ws", forMs: number) =>
      (venueDownActions({ venue, cause, forMs })[0] as { why: string }).why;
    expect(why("sodex", "rest", 45_000)).toMatch(/^SoDEX didn't answer for 45 s\. No new slices\./);
    expect(why("sodex", "price", 31_000)).toMatch(
      /^No fresh SoDEX price for 31 s\. No new slices\./,
    );
    expect(why("sodex", "price", 31_000)).not.toContain("didn't answer");
    expect(why("ondo", "ws", 30_000)).toMatch(
      /^Ondo Perps dropped the live order connection\. No new slices\./,
    );
  });
});

describe("hedge two_exchanges REST down rule (DEC-440, DEC-442)", () => {
  /** Chuỗi kết quả REST `[lúc, ok|fail]` từ trạng thái trống. */
  const run = (events: readonly (readonly [number, "ok" | "fail"])[]) => {
    let t: HedgeRestTrack | undefined;
    for (const [at, o] of events) t = noteHedgeRest(t, o, at);
    return t ?? { okAt: null, firstFailAt: null, lastFailAt: null, fails: 0 };
  };

  it("one slow request that times out right after 30 s is a single try and never counts as down (bot 01a26363)", () => {
    const t = run([
      [1_000, "ok"],
      [36_000, "fail"],
    ]);
    expect(t.fails).toBe(1);
    expect(hedgeRestFailing(t)).toBe(true);
    expect(hedgeRestFailingSince(t)).toBeNull();
  });

  it("calls failing together within a second are one try", () => {
    const t = run([
      [1_000, "ok"],
      [36_000, "fail"],
      [36_400, "fail"],
      [36_900, "fail"],
    ]);
    expect(t.fails).toBe(1);
    expect(hedgeRestFailingSince(t)).toBeNull();
  });

  it("is down after 30 s with no success and at least 3 separate failed tries", () => {
    const t = run([
      [1_000, "ok"],
      [6_000, "fail"],
      [11_000, "fail"],
    ]);
    expect(hedgeRestFailingSince(t)).toBeNull();
    // Hai lần thử chưa đủ dù đã qua 30 s.
    expect(hedgeRestFailingSince({ ...t, lastFailAt: 1_000 + HEDGE_VENUE_DOWN_MS })).toBeNull();
    const down = noteHedgeRest(t, "fail", 1_000 + HEDGE_VENUE_DOWN_MS);
    expect(down.fails).toBe(HEDGE_REST_MIN_FAILS);
    expect(hedgeRestFailingSince(down)).toBe(1_000);
    // Ba lần thử nhưng lần cuối chưa tới 30 s sau mốc: chưa.
    expect(
      hedgeRestFailingSince(noteHedgeRest(t, "fail", 1_000 + HEDGE_VENUE_DOWN_MS - 1)),
    ).toBeNull();
  });

  it("any success clears it, and with no success ever the first failure is the anchor", () => {
    const failing = run([
      [6_000, "fail"],
      [16_000, "fail"],
      [26_000, "fail"],
      [36_000, "fail"],
    ]);
    expect(hedgeRestFailingSince(failing)).toBe(6_000);
    const cleared = noteHedgeRest(failing, "ok", 37_000);
    expect(cleared).toEqual({ okAt: 37_000, firstFailAt: null, lastFailAt: null, fails: 0 });
    expect(hedgeRestFailing(cleared)).toBe(false);
    expect(hedgeRestFailingSince(cleared)).toBeNull();
    expect(hedgeRestFailingSince(run([]))).toBeNull();
  });

  it("probes every 5 s while failing", () => {
    expect(HEDGE_REST_PROBE_MS).toBe(5_000);
  });
});
