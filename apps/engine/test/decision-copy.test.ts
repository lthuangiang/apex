import { isNotSentReject } from "@drift/shared";
import { describe, expect, it } from "vitest";

import {
  exchangeName,
  keySettingsOf,
  MARGIN_PAUSE_WHY,
  marginPauseWhy,
  NO_REAL_POSITION,
  rejectLogText,
  unknownGaveUpWhy,
} from "../src/engine";

// #260: câu Decisions không khẳng định điều DeskLabs chưa kiểm (quy tắc 1.8).

describe("Decisions copy (#260)", () => {
  it("given-up unknown order: written before trades are read, so it never claims there are no trades", () => {
    const why = unknownGaveUpWhy("vf:3:in:0");
    expect(why).toBe(
      "vf:3:in:0: SoDEX accepted it, but it is no longer in the order history, so DeskLabs can't confirm how much of it filled. Check this bot's position on SoDEX.",
    );
    expect(why).not.toMatch(/no trades/);
  });

  it("the reduce-only order the engine drops for a zero real position counts as never sent", () => {
    expect(isNotSentReject(NO_REAL_POSITION)).toBe(true);
  });
});

// #679: tên sàn là tham số. Bot SoDEX giữ nguyên câu đã duyệt; bot Ondo dùng nhãn sàn "Ondo Perps".
describe("Decisions copy per venue (#679)", () => {
  const sodex = { venue: "sodex" } as const;
  const ondo = { venue: "ondo" } as const;

  it("SoDEX bots keep the approved copy, byte for byte", () => {
    expect(exchangeName(sodex)).toBe("SoDEX");
    expect(keySettingsOf(sodex)).toBe("Settings › SoDEX access");
    expect(MARGIN_PAUSE_WHY).toBe(
      "Paused: not enough margin on SoDEX. Add funds or lower the order size or leverage, then resume.",
    );
    expect(marginPauseWhy(exchangeName(sodex))).toBe(MARGIN_PAUSE_WHY);
    expect(rejectLogText("insufficient margin", 3)).toBe(
      "Order refused by SoDEX: insufficient margin (3 in the last minute).",
    );
    expect(unknownGaveUpWhy("c1", exchangeName(sodex))).toBe(unknownGaveUpWhy("c1"));
  });

  it("Ondo bots never say SoDEX", () => {
    const ex = exchangeName(ondo);
    expect(ex).toBe("Ondo Perps");
    expect(keySettingsOf(ondo)).toBe("Settings › Ondo Perps");
    for (const text of [
      marginPauseWhy(ex),
      rejectLogText("post only", 2, ex),
      unknownGaveUpWhy("vm:1:b:0", ex),
    ]) {
      expect(text).toContain("Ondo Perps");
      expect(text).not.toContain("SoDEX");
    }
  });
});
