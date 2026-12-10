import { randomUUID } from "node:crypto";

import { hedgePairsSchema } from "@drift/shared";
import { SodexRestClient, type MarkPrice, type PerpsSymbol } from "@drift/sodex";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { hourlyReturns, pairStats, rankPairs } from "../src/modules/hedge/pairs";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #713 (S14, DEC-433): gợi ý cặp Hedge cho role team. Nến 1m chèn thẳng vào `candles_1m`; danh sách Perps và mark prices
// của SoDEX giả bằng spy trên `SodexRestClient` (mock SoDEX chung chỉ có BTC-USD cố định).

const HOUR = 3_600_000;
const X = "HXA-USD";
const Y = "HXB-USD";
const Z = "HXC-USD";
/** Chỉ 300 giờ dữ liệu: dưới ngưỡng 360 giờ chung, mọi cặp có W bị bỏ. */
const W = "HXD-USD";
const HALTED = "HXE-USD";

const state = { enabled: true, markFails: false };
let env: TestEnv;

function perps(name: string, extra: Partial<PerpsSymbol> = {}): PerpsSymbol {
  return {
    id: 1n,
    name,
    pricePrecision: 2,
    tickSize: "0.01",
    minPrice: "0.01",
    maxPrice: "1000000",
    quantityPrecision: 4,
    stepSize: "0.0001",
    minQuantity: "0.0001",
    maxQuantity: "100000",
    marketMinQuantity: "0.0001",
    marketMaxQuantity: "100000",
    minNotional: "5",
    maxNotional: "100000000",
    status: "TRADING",
    maxLeverage: 20,
    fundingInterval: 3600,
    makerFee: "0.00012",
    takerFee: "0.0004",
    ...extra,
  };
}

const mark = (symbol: string, fundingRate: string): MarkPrice => ({
  symbol,
  markPrice: "100",
  indexPrice: "100",
  fundingRate,
  nextFundingTime: 0,
});

/** LCG tất định: lợi nhuận giả lặp lại được. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}

/** Chèn 2 nến mỗi giờ (phút 10 với close rác, phút 50 với close thật) để kiểm "close cuối của giờ". */
async function seed(market: string, closes: number[]) {
  const end = Math.floor(env.clock.now.getTime() / HOUR) * HOUR - HOUR;
  const markets: string[] = [];
  const ts: string[] = [];
  const cl: string[] = [];
  closes.forEach((c, i) => {
    const h = end - (closes.length - 1 - i) * HOUR;
    markets.push(market, market);
    ts.push(new Date(h + 10 * 60_000).toISOString(), new Date(h + 50 * 60_000).toISOString());
    cl.push("1", c.toFixed(6));
  });
  await env.pool.query(
    `insert into candles_1m (market, ts, open, high, low, close, volume)
     select m, t::timestamptz, c::numeric, c::numeric, c::numeric, c::numeric, 1
     from unnest($1::text[], $2::text[], $3::text[]) as u(m, t, c)`,
    [markets, ts, cl],
  );
}

function walk(returns: number[]): number[] {
  const out = [100];
  for (const r of returns) out.push((out.at(-1) ?? 100) * (1 + r));
  return out;
}

beforeAll(async () => {
  env = await startTestEnv({ hedgeEnabled: () => state.enabled });
  const a = rng(1);
  const b = rng(2);
  const c = rng(3);
  const rx: number[] = [];
  const ry: number[] = [];
  const rz: number[] = [];
  for (let i = 0; i < 700; i++) {
    const base = a() * 0.02;
    rx.push(base);
    ry.push(base * 0.9 + b() * 0.002); // đi cùng X gần như mọi giờ
    rz.push(c() * 0.02); // độc lập
  }
  await seed(X, walk(rx));
  await seed(Y, walk(ry));
  await seed(Z, walk(rz));
  await seed(W, walk(rx.slice(0, 300)));
  await seed(HALTED, walk(rx));
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await env.close();
});

beforeEach(() => {
  state.enabled = true;
  state.markFails = false;
  vi.spyOn(SodexRestClient.prototype, "getPerpsSymbols").mockImplementation(() =>
    Promise.resolve([
      perps(X),
      perps(Y, { maxLeverage: 10 }),
      perps(Z, { makerFee: undefined, takerFee: undefined }),
      perps(W),
      perps(HALTED, { status: "HALT" }),
    ]),
  );
  vi.spyOn(SodexRestClient.prototype, "getMarkPrices").mockImplementation(() =>
    state.markFails
      ? Promise.reject(new Error("mark prices down"))
      : Promise.resolve([mark(X, "0.0002"), mark(Y, "-0.0001"), mark(Z, "0.00005")]),
  );
});

async function user(role: "team" | "user") {
  const client = new TestClient(env.app);
  const email = `hedge-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  if (role === "team")
    await env.pool.query("update users set role = 'team' where email = $1", [email]);
  return client;
}

const URL = "/api/v1/team/hedge/pairs?venue=sodex";

describe("GET /api/v1/team/hedge/pairs (#713)", () => {
  it("is 404 when HEDGE_ENABLED is off, even for team", async () => {
    state.enabled = false;
    const team = await user("team");
    expect((await team.request("GET", URL)).statusCode).toBe(404);
  });

  it("is 404 for non-team users", async () => {
    const plain = await user("user");
    expect((await plain.request("GET", URL)).statusCode).toBe(404);
  });

  it("is 404 for venue=ondo (phase 1) and 400 for an unknown venue", async () => {
    const team = await user("team");
    expect((await team.request("GET", "/api/v1/team/hedge/pairs?venue=ondo")).statusCode).toBe(404);
    expect((await team.request("GET", "/api/v1/team/hedge/pairs?venue=x")).statusCode).toBe(400);
    expect((await team.request("GET", "/api/v1/team/hedge/pairs")).statusCode).toBe(400);
  });

  it("ranks pairs by 1h-return correlation and orients A by lower funding", async () => {
    const team = await user("team");
    const res = await team.request("GET", URL);
    expect(res.statusCode).toBe(200);
    const body = hedgePairsSchema.parse(res.json());
    expect(body.venue).toBe("sodex");
    expect(body.windowDays).toBe(30);
    expect(body.markets.map((m) => m.market)).toEqual([X, Y, Z, W].sort());
    expect(body.markets.find((m) => m.market === Y)).toEqual({
      market: Y,
      fundingRate: "-0.0001",
      makerFee: "0.00012",
      takerFee: "0.0004",
      maxLeverage: 10,
    });
    // Thiếu phí / funding → null, không 0.
    expect(body.markets.find((m) => m.market === Z)).toMatchObject({
      makerFee: null,
      takerFee: null,
    });
    expect(body.markets.find((m) => m.market === W)?.fundingRate).toBeNull();

    // W chỉ có 300 giờ: không cặp nào có W. Còn 3 cặp của X, Y, Z.
    expect(body.pairs).toHaveLength(3);
    expect(body.pairs.some((p) => p.marketA === W || p.marketB === W)).toBe(false);
    const top = body.pairs[0];
    // Y funding thấp hơn X → A = Y.
    expect(top).toMatchObject({ marketA: Y, marketB: X });
    expect(Number(top?.together)).toBeGreaterThan(0.95);
    expect(Number(top?.correlation)).toBeGreaterThan(0.95);
    // 700 lợi nhuận liền nhau (701 close).
    expect(top?.hours).toBe(700);
    for (const p of body.pairs.slice(1)) {
      expect(Number(p.together)).toBeLessThan(0.7);
      expect(p.together).toMatch(/^-?\d+(\.\d{1,4})?$/);
    }
    // S14: xếp theo tương quan lợi nhuận 1h, `together` chỉ hiển thị phụ.
    const r = body.pairs.map((p) => Number(p.correlation));
    expect([...r].sort((a, b) => b - a)).toEqual(r);
    // Cặp X–Z: X funding 0.0002 > Z 0.00005 → A = Z.
    expect(
      body.pairs.find(
        (p) => [p.marketA, p.marketB].includes(X) && [p.marketA, p.marketB].includes(Z),
      ),
    ).toMatchObject({
      marketA: Z,
      marketB: X,
    });
  });

  it("keeps working with null funding when mark prices fail (alphabetical A/B)", async () => {
    // Funding cache 60 s: qua hạn để đọc lại mark prices.
    env.clock.now = new Date(env.clock.now.getTime() + 61_000);
    state.markFails = true;
    const team = await user("team");
    const res = await team.request("GET", URL);
    expect(res.statusCode).toBe(200);
    const body = hedgePairsSchema.parse(res.json());
    expect(body.markets.every((m) => m.fundingRate === null)).toBe(true);
    expect(body.pairs[0]).toMatchObject({ marketA: X, marketB: Y });
  });

  it("reads mark prices at most once per 60 s, shared by concurrent requests", async () => {
    env.clock.now = new Date(env.clock.now.getTime() + 61_000);
    const spy = vi.spyOn(SodexRestClient.prototype, "getMarkPrices");
    spy.mockClear();
    const team = await user("team");
    const [a, b] = await Promise.all([team.request("GET", URL), team.request("GET", URL)]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect((await team.request("GET", URL)).statusCode).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("hedge pair stats (pure)", () => {
  const series = (rs: number[], start = 0) => new Map(rs.map((r, i) => [(start + i) * HOUR, r]));

  it("hourlyReturns uses consecutive hours only", () => {
    const closes = new Map([
      [0, 100],
      [HOUR, 110],
      [3 * HOUR, 121], // giờ 2 thiếu: không có lợi nhuận ở giờ 3
      [4 * HOUR, 108.9],
    ]);
    const r = hourlyReturns(closes);
    expect([...r.keys()]).toEqual([HOUR, 4 * HOUR]);
    expect(r.get(HOUR)).toBeCloseTo(0.1, 12);
    expect(r.get(4 * HOUR)).toBeCloseTo(-0.1, 12);
  });

  it("pairStats computes together over moving hours and Pearson correlation", () => {
    const a = series([0.01, -0.02, 0, 0.03, 0.01]);
    const b = series([0.02, -0.01, 0.01, -0.01, 0]);
    const s = pairStats(a, b, 5, 1);
    // Cùng động: giờ 0, 1, 3 → cùng dấu ở 0, 1 → 2/3.
    expect(s?.together).toBeCloseTo(2 / 3, 12);
    expect(s?.hours).toBe(5);
    expect(s?.bothMoved).toBe(3);
    // Pearson tính tay: mx = 0.006, my = 0.002.
    const xs = [0.01, -0.02, 0, 0.03, 0.01].map((v) => v - 0.006);
    const ys = [0.02, -0.01, 0.01, -0.01, 0].map((v) => v - 0.002);
    const sxy = xs.reduce((acc, v, i) => acc + v * (ys[i] ?? 0), 0);
    const sxx = xs.reduce((acc, v) => acc + v * v, 0);
    const syy = ys.reduce((acc, v) => acc + v * v, 0);
    expect(s?.correlation).toBeCloseTo(sxy / Math.sqrt(sxx * syy), 12);
  });

  it("pairStats aligns on shared hours and skips thin, flat or never-moving pairs", () => {
    const a = series([0.01, 0.02, 0.03, 0.04]);
    const b = series([0.01, 0.02, 0.03, 0.05], 2); // chung giờ 2, 3
    expect(pairStats(a, b, 2, 1)?.hours).toBe(2);
    expect(pairStats(a, b, 3, 1)).toBeNull();
    // Phương sai 0.
    expect(pairStats(series([0.01, 0.01, 0.01]), series([0.01, 0.02, 0.03]), 3, 1)).toBeNull();
    // Không giờ nào cả hai cùng động.
    expect(pairStats(series([0.01, 0, 0.02]), series([0, 0.01, 0]), 3, 1)).toBeNull();
    // Cả hai cùng động ít hơn ngưỡng (mặc định 200 giờ): bỏ, dù chiều luôn khớp.
    const thin = series([0.01, 0, 0, 0.02, 0]);
    expect(pairStats(thin, thin, 5, 3)).toBeNull();
    expect(pairStats(thin, thin, 5, 2)?.together).toBe(1);
    expect(
      pairStats(
        series(Array.from({ length: 400 }, (_, i) => (i % 2 ? 0.01 : -0.01))),
        series(Array.from({ length: 400 }, (_, i) => (i % 3 ? 0.01 : -0.02))),
      ),
    ).not.toBeNull();
  });

  it("rankPairs orders by correlation, then together", () => {
    const base = [0.01, -0.01, 0.02, -0.02, 0.01, 0.03];
    const ranked = rankPairs(
      new Map([
        ["A", series(base)],
        ["B", series(base.map((v) => v * 2))],
        ["C", series([0.01, 0.01, -0.02, 0.02, -0.01, 0.01])],
      ]),
      6,
      1,
    );
    expect(ranked[0]).toMatchObject({ a: "A", b: "B", together: 1, hours: 6 });
    expect(ranked[0]?.correlation).toBeCloseTo(1, 12);
    expect(ranked).toHaveLength(3);
    const c = ranked.map((p) => p.correlation);
    expect([...c].sort((x, y) => y - x)).toEqual(c);
  });
});
