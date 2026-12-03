import { describe, expect, it } from "vitest";

import {
  initials,
  nowPcts,
  resultPct,
  stockName,
  stockResult,
  sumOrNull,
} from "../stock-index-view";

// Phép tính hiển thị của bảng thành phần Stock Index (#641, DEC-417): thiếu dữ liệu → null, không bao giờ 0.

describe("stock index view helpers", () => {
  it("Now is each stock's share of the stocks' value (cash left out), one decimal", () => {
    const m = nowPcts([
      { ticker: "AAPL", value: "6.11" },
      { ticker: "GOOGL", value: "6.65" },
      { ticker: "AMZN", value: "6.43" },
      { ticker: "META", value: "6.14" },
    ]);
    expect([...m.values()]).toEqual([24.1, 26.3, 25.4, 24.2]);
  });

  it("Now is null for every stock when any value is missing or the total is zero", () => {
    expect([
      ...nowPcts([
        { ticker: "A", value: "1" },
        { ticker: "B", value: null },
      ]).values(),
    ]).toEqual([null, null]);
    expect([...nowPcts([{ ticker: "A", value: "0" }]).values()]).toEqual([null]);
  });

  it("stock result is value minus cost held; null without either", () => {
    expect(stockResult({ value: "6.11", costHeld: "5.94" })).toBe("0.17");
    expect(stockResult({ value: null, costHeld: "5.94" })).toBeNull();
    expect(stockResult({ value: "6.11", costHeld: null })).toBeNull();
  });

  it("result % of put in; null when put in is zero or result missing", () => {
    expect(resultPct("0.43", "25")).toBe(1.7);
    expect(resultPct("-0.29", "50")).toBe(-0.6);
    expect(resultPct(null, "25")).toBeNull();
    expect(resultPct("1", "0")).toBeNull();
  });

  it("sums money only when every part is known", () => {
    expect(sumOrNull(["25.75", "7.11"])).toBe("32.86");
    expect(sumOrNull(["25.75", null])).toBeNull();
    expect(sumOrNull([])).toBe("0");
  });

  it("company names and index initials", () => {
    expect(stockName("NVDA")).toBe("NVIDIA");
    expect(stockName("ZZZZ")).toBeNull();
    expect(initials("Big Tech")).toBe("BT");
    expect(initials("chips")).toBe("CH");
  });
});
