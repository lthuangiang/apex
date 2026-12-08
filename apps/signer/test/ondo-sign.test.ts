import { Writable } from "node:stream";

import type pg from "pg";
import { describe, expect, it } from "vitest";

import { buildSignerApp, SIGNER_LOG_REDACT_PATHS } from "../src/app";
import {
  isFreshOndoTimestamp,
  ondoRestSignInputSchema,
  ondoWsLoginSignInputSchema,
  signOndoRest,
  signOndoWsLogin,
} from "../src/ondo-sign";
import type { VaultTransit } from "../src/vault";

// #674 (DEC-421). Vector tính độc lập bằng openssl, không dùng code của repo:
//   printf '%s' '<payload>' | openssl dgst -sha256 -hmac 'ondoApiSecret_testVectorSecret0001' -hex
// Secret là chuỗi giả, không phải key thật.
const SECRET = Buffer.from("ondoApiSecret_testVectorSecret0001", "utf8");
const TS = "1765180800000";

describe("Ondo HMAC (known vectors)", () => {
  it("signs GET /v1/api_keys with an empty body", () => {
    expect(
      signOndoRest(SECRET, { timestamp: TS, method: "GET", path: "/v1/api_keys", body: "" }),
    ).toBe("679974770995b0a37e9e08c66255de1387835af53e0be25f1e54a956999fbbd8");
  });

  it("signs a POST with the exact body bytes", () => {
    expect(
      signOndoRest(SECRET, {
        timestamp: TS,
        method: "POST",
        path: "/v1/perps/orders",
        body: '{"market":"NVDA-USD.P","side":"buy"}',
      }),
    ).toBe("4fb7c75fc13cb5a085ec4f9b1ad812b33f8c8f43bd74294b877d784f9b0bcf7e");
  });

  it("signs the already-encoded query as received (%2C stays encoded)", () => {
    expect(
      signOndoRest(SECRET, {
        timestamp: TS,
        method: "DELETE",
        path: "/v1/perps/orders?clientOrderIds=a%2Cb",
        body: "",
      }),
    ).toBe("e012b2c1ff3a9d5b2e2d168ae3b97e0b729ef4fd6f1d1542313625d599538686");
  });

  it("signs the WS login payload", () => {
    expect(signOndoWsLogin(SECRET, { time: TS })).toBe(
      "512cdfe8296608402e2fcd002505750ea87b0cbdc6447efb126e3afff06b51e8",
    );
  });
});

describe("Ondo sign input (refuses arbitrary payloads)", () => {
  const ok = { timestamp: TS, method: "GET", path: "/v1/api_keys", body: "" };

  it("accepts a structured REST input", () => {
    expect(ondoRestSignInputSchema.safeParse(ok).success).toBe(true);
  });

  it.each([
    ["a raw payload field", { ...ok, payload: `${TS}GET/v1/api_keys` }],
    ["a payload-only body", { payload: `${TS}GET/v1/api_keys` }],
    ["a lowercase method", { ...ok, method: "get" }],
    ["an unknown method", { ...ok, method: "TRACE" }],
    ["a path outside /v1/", { ...ok, path: "/v2/api_keys" }],
    ["a full URL", { ...ok, path: "https://api.ondoperps-sandbox.xyz/v1/api_keys" }],
    ["a path with a space", { ...ok, path: "/v1/api keys" }],
    ["a path with a newline", { ...ok, path: "/v1/api_keys\nGET" }],
    ["a path with a fragment", { ...ok, path: "/v1/api_keys#x" }],
    ["a non-numeric timestamp", { ...ok, timestamp: "now" }],
    ["a seconds timestamp", { ...ok, timestamp: "1765180800" }],
    ["a non-JSON body", { ...ok, body: "transfer all" }],
    ["a JSON scalar body", { ...ok, body: '"x"' }],
  ])("rejects %s", (_name, input) => {
    expect(ondoRestSignInputSchema.safeParse(input).success).toBe(false);
  });

  it("accepts only { time } for WS login", () => {
    expect(ondoWsLoginSignInputSchema.safeParse({ time: TS }).success).toBe(true);
    expect(ondoWsLoginSignInputSchema.safeParse({ time: TS, payload: "x" }).success).toBe(false);
    expect(ondoWsLoginSignInputSchema.safeParse({ time: "1" }).success).toBe(false);
  });

  it("refuses timestamps more than 60 s from the signer clock", () => {
    const now = Number(TS);
    expect(isFreshOndoTimestamp(TS, now + 59_000)).toBe(true);
    expect(isFreshOndoTimestamp(TS, now - 60_000)).toBe(true);
    expect(isFreshOndoTimestamp(TS, now + 61_000)).toBe(false);
    expect(isFreshOndoTimestamp(TS, now - 61_000)).toBe(false);
  });
});

describe("signer logger redaction (Ondo)", () => {
  it("never writes Ondo signatures, key ids or secrets", () => {
    const lines: string[] = [];
    const app = buildSignerApp({
      pool: {} as pg.Pool,
      vault: {} as VaultTransit,
      logLevel: "trace",
      logStream: new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    });
    const sign = signOndoWsLogin(SECRET, { time: TS });
    const keyId = "ondoKeyId_redactCheckKey4f2a";
    const secret = SECRET.toString("utf8");
    app.log.info({ body: { keyId, secret } }, "store");
    app.log.info({ headers: { "ONDO-SIGN": sign, "ONDO-KEY-ID": keyId } }, "rest");
    app.log.info({ args: { key: keyId, sign } }, "ws");
    app.log.info({ result: { signature: sign, sign, apiSecret: secret } }, "sign");
    const out = lines.join("");
    expect(lines).toHaveLength(4);
    expect(out).not.toContain(sign);
    expect(out).not.toContain(secret);
    expect(out).not.toContain(keyId);
    expect(SIGNER_LOG_REDACT_PATHS).toContain('headers["ONDO-SIGN"]');
  });
});
