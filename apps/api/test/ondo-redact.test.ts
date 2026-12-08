import { Writable } from "node:stream";

import pino from "pino";
import { describe, expect, it } from "vitest";

import { API_LOG_REDACT_PATHS, REDACT_PATHS } from "../src/app";

// #674 (DEC-421): logger api che secret Ondo dán vào, header `ONDO-SIGN`, `args.sign` và chữ ký. Giá trị giả.
const SECRET = "ondoApiSecret_redactCheckSecret9999";
const SIGN = "679974770995b0a37e9e08c66255de1387835af53e0be25f1e54a956999fbbd8";
const KEY_ID = "ondoKeyId_redactCheckKey4f2a";

describe("api logger redaction (Ondo)", () => {
  it("keeps the fixed list and adds the Ondo paths", () => {
    for (const path of REDACT_PATHS) expect(API_LOG_REDACT_PATHS).toContain(path);
    expect(API_LOG_REDACT_PATHS).toContain('req.headers["ondo-sign"]');
    expect(new Set(API_LOG_REDACT_PATHS).size).toBe(API_LOG_REDACT_PATHS.length);
  });

  it("never writes a pasted Ondo secret, signature or key id", () => {
    const lines: string[] = [];
    const log = pino(
      { level: "trace", redact: { paths: API_LOG_REDACT_PATHS, censor: "[redacted]" } },
      new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    );
    log.info({ body: { environment: "sandbox", keyId: KEY_ID, secret: SECRET } }, "paste");
    log.info({ req: { headers: { "ondo-sign": SIGN, "ondo-key-id": KEY_ID } } }, "rest");
    log.info({ headers: { "ONDO-SIGN": SIGN, "ONDO-KEY-ID": KEY_ID } }, "rest");
    log.info({ args: { key: KEY_ID, sign: SIGN } }, "ws");
    log.info({ result: { signature: SIGN, sign: SIGN, apiSecret: SECRET } }, "sign");
    const out = lines.join("");
    expect(lines).toHaveLength(5);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(SIGN);
    expect(out).not.toContain(KEY_ID);
  });
});
