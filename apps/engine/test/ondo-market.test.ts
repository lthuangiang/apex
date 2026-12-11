import { describe, expect, it } from "vitest";

import { redisOndoMarket } from "../src/ondo-market";

// Đọc dữ liệu thị trường Ondo từ khoá Redis của marketdata (DEC-423). Không gọi mạng.

const M = "DRAM-USD.P";
function kv(values: Record<string, unknown>) {
  return {
    get: (key: string) => {
      const v = values[key];
      return Promise.resolve(
        v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v),
      );
    },
  };
}

describe("redisOndoMarket", () => {
  it("builds market rules from md:instr:ondo (minSize null = one step)", async () => {
    const r = redisOndoMarket(
      kv({
        [`md:instr:ondo:${M}`]: {
          market: M,
          tickSize: "0.01",
          sizeStep: "0.1",
          minSize: null,
          maxLeverage: "10",
          disabled: false,
          at: 1,
        },
      }),
    );
    expect(await r.rules(M)).toMatchObject({
      tickSize: "0.01",
      stepSize: "0.1",
      minQuantity: "0.1",
      maxLeverage: 10,
    });
    // Không đọc khoá SoDEX, không có khoá thì không có rules.
    expect(await r.rules("DRAM-USD")).toBeUndefined();
  });

  it("reads last, book, depth top and candles; bad data is treated as missing", async () => {
    const r = redisOndoMarket(
      kv({
        [`md:last:ondo:${M}`]: { price: "41.5", at: 10 },
        [`md:book:ondo:${M}`]: { s: M, b: "41.4", a: "41.6", E: 9, at: 11 },
        [`md:depth:ondo:${M}`]: {
          s: M,
          bids: [
            ["41.4", "10"],
            ["41.3", "5"],
          ],
          asks: [["41.6", "2"]],
          E: 9,
          at: 11,
        },
        [`md:candles:ondo:${M}`]: {
          s: M,
          candles: [{ t: 0, o: "41", h: "42", l: "40", c: "41.5", v: "3" }],
          at: 60_000,
        },
        "md:last:ondo:BAD-USD.P": "{not json",
        "md:book:ondo:BAD-USD.P": { s: "BAD-USD.P", b: "2", a: "1", E: 1, at: 1 },
      }),
    );
    expect(await r.last(M)).toEqual({ price: "41.5", at: 10 });
    expect(await r.book(M)).toEqual({ bid: "41.4", ask: "41.6", at: 11 });
    expect(await r.depthTop(M)).toEqual({
      bid: "41.4",
      ask: "41.6",
      bidNotional: "620.5",
      askNotional: "83.2",
      at: 11,
    });
    expect(await r.candles(M)).toHaveLength(1);
    expect(await r.last("BAD-USD.P")).toBeNull();
    // Sổ chéo (bid ≥ ask) không dùng được.
    expect(await r.book("BAD-USD.P")).toBeNull();
    expect(await r.candles("BAD-USD.P")).toEqual([]);
  });

  it("returns the feed state, unknown when the key is missing or odd", async () => {
    const r = redisOndoMarket(
      kv({ [`md:feed:ondo:${M}`]: "closed", "md:feed:ondo:ODD-USD.P": "maybe" }),
    );
    expect(await r.feed(M)).toBe("closed");
    expect(await r.feed("ODD-USD.P")).toBe("unknown");
    expect(await r.feed("NONE-USD.P")).toBe("unknown");
  });
});
