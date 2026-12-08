import { describe, expect, it } from "vitest";

import { OndoClock, type OndoServerTimeSample } from "../clock";

function clockWith(samples: OndoServerTimeSample[], now: () => number) {
  let calls = 0;
  const clock = new OndoClock({
    sample: () => {
      calls += 1;
      const s = samples.shift();
      return s === undefined ? Promise.reject(new Error("no sample")) : Promise.resolve(s);
    },
    now,
  });
  return { clock, calls: () => calls };
}

describe("OndoClock", () => {
  it("uses the round-trip midpoint for /status serverTime and stays 500 ms behind", async () => {
    const t = 1_000_000;
    const { clock } = clockWith(
      [{ serverTimeMs: t + 5_100, sentAtMs: t, receivedAtMs: t + 200, source: "status" }],
      () => t + 200,
    );
    // Server ≈ máy + 5 s; timestamp = máy + 5 s − 500 ms.
    await expect(clock.timestamp()).resolves.toBe(String(t + 200 + 5_000 - 500));
  });

  it("measures the Date header against the receive time (never ahead of the server)", async () => {
    const t = 1_000_000;
    const { clock } = clockWith(
      [{ serverTimeMs: t + 3_000, sentAtMs: t, receivedAtMs: t + 400, source: "date_header" }],
      () => t + 400,
    );
    await expect(clock.nowMs()).resolves.toBe(t + 400 + 3_000 - 400 - 500);
  });

  it("syncs once for concurrent callers, resyncs after invalidate or when stale", async () => {
    let now = 0;
    const sample = (): OndoServerTimeSample => ({
      serverTimeMs: now,
      sentAtMs: now,
      receivedAtMs: now,
      source: "status",
    });
    const { clock, calls } = clockWith([sample(), sample(), sample()], () => now);
    await Promise.all([clock.nowMs(), clock.nowMs(), clock.nowMs()]);
    expect(calls()).toBe(1);
    clock.invalidate();
    await clock.nowMs();
    expect(calls()).toBe(2);
    now += 5 * 60_000 + 1;
    await clock.nowMs();
    expect(calls()).toBe(3);
  });
});
