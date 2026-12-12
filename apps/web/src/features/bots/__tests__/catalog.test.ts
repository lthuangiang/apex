import { HIDDEN_STRATEGIES } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { catalogFor, DEFAULT_CATALOG_FEATURES } from "../catalog";

// Strategy Lab và Landing đếm cùng một danh mục (báo cáo test E20). Adaptive DCA (Beta) bật cho mọi tài khoản
// (DEC-218). 7 chiến lược ẩn khỏi UI (DEC-434, #708): tài khoản mới thấy 5 chiến lược.

describe("strategy catalog", () => {
  it("counts what a new account sees in Strategy Lab", () => {
    const c = catalogFor(DEFAULT_CATALOG_FEATURES);
    expect(c.slice(0, 2)).toEqual(["volume_maker", "volume_farm"]);
    expect(c).toContain("copy_trade");
    expect(c).toContain("adaptive_dca");
    expect(c).toEqual(["volume_maker", "volume_farm", "spot_grid", "adaptive_dca", "copy_trade"]);
  });

  it("never shows a hidden strategy, whatever the flags", () => {
    const all = catalogFor({
      volumeMaker: true,
      volumeFarm: true,
      adaptiveDca: true,
      aiDesk: true,
    });
    for (const h of HIDDEN_STRATEGIES) expect(all).not.toContain(h);
    // Hedge (DEC-433) chỉ cho team, chưa có thẻ; danh sách ẩn không đụng tới nó.
    expect(all).not.toContain("hedge");
  });

  it("drops Adaptive DCA when the team turns it off for an account", () => {
    expect(catalogFor({ ...DEFAULT_CATALOG_FEATURES, adaptiveDca: false })).not.toContain(
      "adaptive_dca",
    );
  });

  it("follows the account's flags", () => {
    const off = catalogFor({
      volumeMaker: false,
      volumeFarm: false,
      adaptiveDca: false,
      aiDesk: false,
    });
    expect(off).toEqual(["spot_grid"]);
    const all = catalogFor({
      volumeMaker: true,
      volumeFarm: true,
      adaptiveDca: true,
      aiDesk: true,
    });
    expect(all).toHaveLength(5);
  });
});
