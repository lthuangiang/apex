import { describe, expect, it } from "vitest";

import { ondoRestSignPayload, ondoWsLoginPayload } from "../signer";

import { FAKE_SECRET, FakeOndoSigner, hmacHex } from "./fake-signer";

// Vector tính độc lập bằng Python `hmac.new(secret, msg, hashlib.sha256).hexdigest()` (cùng cách ví dụ Python trong
// api_key_authentication.md), với secret giả của test.

describe("Ondo signing payloads", () => {
  it("concatenates timestamp, uppercase method, path with query and body without separators", () => {
    expect(
      ondoRestSignPayload({
        timestamp: "1700000000000",
        method: "GET",
        path: "/v1/perps/orders?market=AAPL-USD.P&limit=1000",
        body: "",
      }),
    ).toBe("1700000000000GET/v1/perps/orders?market=AAPL-USD.P&limit=1000");
  });

  it("signs the WS login as time + ondo_perps_ws_login", () => {
    expect(ondoWsLoginPayload({ time: "1700000000000" })).toBe("1700000000000ondo_perps_ws_login");
  });

  it("matches an independently computed HMAC-SHA256 hex for a GET with query", () => {
    const message = ondoRestSignPayload({
      timestamp: "1700000000000",
      method: "GET",
      path: "/v1/perps/orders?market=AAPL-USD.P&limit=1000",
      body: "",
    });
    expect(hmacHex(FAKE_SECRET, message)).toBe(
      "4ad7f7e0fbd13a7c4378d1f6363d6bbda8a61233b2eb18722dae2efe2f359e3d",
    );
  });

  it("matches an independently computed HMAC-SHA256 hex for a POST body and the WS login", async () => {
    const signer = new FakeOndoSigner();
    await expect(
      signer.signRest({
        timestamp: "1700000000000",
        method: "POST",
        path: "/v1/perps/orders",
        body: '{"market":"NVDA-USD.P","side":"buy","size":"1","price":"100"}',
      }),
    ).resolves.toBe("a811f707002bf0136e87faa20497399d75ca036748c5703ae44f7a38fb40c362");
    await expect(signer.signWsLogin({ time: "1700000000000" })).resolves.toBe(
      "ef18b875cc160ba29cf2a3b4710579f66c3d64c6eec51c3cb2326d44aa4d2f73",
    );
  });
});
