import { describe, expect, it } from "vitest";

import {
  REBAL_BUY_DONE_RE,
  REBAL_BUY_SPENT_RE,
  REBAL_LOG,
  rebalBuyDoneDecision,
  rebalBuyDoneWhy,
} from "../rebalancing";

// Câu nhật ký S6 mà Activity của My Wealth đọc lại (DEC-417): câu tạo ra phải khớp mẫu mà API dùng để đọc.

describe("S6 log lines read back by My Wealth Activity", () => {
  it("Buy {k} of {n} done matches the reader pattern", () => {
    expect(rebalBuyDoneDecision(3, 10)).toBe("Buy 3 of 10 done");
    expect(REBAL_BUY_DONE_RE.test(rebalBuyDoneDecision(3, 10))).toBe(true);
    expect(REBAL_BUY_DONE_RE.test("Buy plan finished")).toBe(false);
  });

  it("the buy line's why gives back the amount spent", () => {
    expect(rebalBuyDoneWhy("4.99", 4)).toBe("4.99 vUSDC across 4 stocks.");
    expect(rebalBuyDoneWhy("5.00", 1)).toBe("5.00 vUSDC across 1 stock.");
    expect(REBAL_BUY_SPENT_RE.exec(rebalBuyDoneWhy("4.99", 4))?.[1]).toBe("4.99");
  });

  it("fixed decisions", () => {
    expect(REBAL_LOG).toEqual({
      initial: "Initial allocation",
      rebalanced: "Rebalanced",
      planFinished: "Buy plan finished",
    });
  });
});
