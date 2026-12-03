import { describe, expect, it } from "vitest";

import { formatQuantity, formatUsd, moneySign } from "../format";

// #634: dấu tiền xét sau khi làm tròn; số lượng nhỏ không bị làm tròn về "0.00".

describe("formatUsd", () => {
  it("decides the sign after rounding to 2 decimals", () => {
    expect(formatUsd("-0.0004")).toBe("$0.00");
    expect(formatUsd("-0.0004", true)).toBe("$0.00");
    expect(formatUsd("0.004", true)).toBe("$0.00");
    expect(formatUsd("-0.005")).toBe("−$0.01");
  });

  it("puts the sign before the dollar sign", () => {
    expect(formatUsd("-1.69")).toBe("−$1.69");
    expect(formatUsd("-1.69", true)).toBe("−$1.69");
    expect(formatUsd("1234.5")).toBe("$1,234.50");
    expect(formatUsd("1234.5", true)).toBe("+$1,234.50");
  });

  it("returns null for missing values", () => {
    expect(formatUsd(null)).toBeNull();
    expect(formatUsd(undefined)).toBeNull();
  });

  it("moneySign matches the rounded text", () => {
    expect(moneySign("-0.0004")).toBe(0);
    expect(moneySign("-0.29")).toBe(-1);
    expect(moneySign("0.3")).toBe(1);
    expect(moneySign("0")).toBe(0);
  });
});

describe("formatQuantity", () => {
  it("shows up to 6 decimals and trims trailing zeros", () => {
    expect(formatQuantity("0.004042")?.text).toBe("0.004042");
    expect(formatQuantity("0.402000")?.text).toBe("0.402");
    expect(formatQuantity("0.0040420000")?.text).toBe("0.004042");
  });

  it("keeps at least 2 decimals", () => {
    expect(formatQuantity("12.5")?.text).toBe("12.50");
    expect(formatQuantity("3")?.text).toBe("3.00");
    expect(formatQuantity("1234.123456")?.text).toBe("1,234.123456");
  });

  it("rounds past 6 decimals and keeps the full value for the tooltip", () => {
    expect(formatQuantity("0.12345678")).toEqual({ text: "0.123457", full: "0.12345678" });
    expect(formatQuantity("0.0000001")).toEqual({ text: "< 0.000001", full: "0.0000001" });
    expect(formatQuantity("0")).toEqual({ text: "0.00", full: null });
  });

  it("returns null for missing values", () => {
    expect(formatQuantity(null)).toBeNull();
  });
});
