import { describe, expect, it } from "vitest";

import { notifyOwner } from "../src/engine";

// #679: thông báo của bot Ondo không còn bị bỏ vì gửi id account Ondo trong `sodexAccountId`.
describe("jobs.notify owner per venue (#679)", () => {
  it("SoDEX bots keep sodexAccountId", () => {
    expect(
      notifyOwner({
        venue: "sodex",
        id: "a1",
        address: "0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db",
        sodexAccountId: 1n,
        apiKeyId: "k",
        apiKeyName: "n",
      }),
    ).toEqual({ sodexAccountId: "a1" });
  });

  it("Ondo bots send ondoAccountId, never sodexAccountId", () => {
    const owner = notifyOwner({
      venue: "ondo",
      id: "o1",
      keyId: "ondoKeyId_TESTONLY",
      last4: "ONLY",
      environment: "sandbox",
    });
    expect(owner).toEqual({ ondoAccountId: "o1" });
    expect(owner).not.toHaveProperty("sodexAccountId");
  });
});
