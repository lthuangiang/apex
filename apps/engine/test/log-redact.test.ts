import { Writable } from "node:stream";

import pino from "pino";
import { describe, expect, it } from "vitest";

import { ENGINE_LOG_REDACT } from "../src/log";

// #674 (DEC-421): logger engine che header `ONDO-SIGN`, `args.sign` của WS login, secret và chữ ký. Giá trị giả.
const SECRET = "ondoApiSecret_redactCheckSecret9999";
const SIGN = "679974770995b0a37e9e08c66255de1387835af53e0be25f1e54a956999fbbd8";
const KEY_ID = "ondoKeyId_redactCheckKey4f2a";

describe("engine logger redaction (Ondo)", () => {
  it("never writes Ondo signatures, key ids or secrets", () => {
    const lines: string[] = [];
    const log = pino(
      { level: "trace", redact: ENGINE_LOG_REDACT },
      new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    );
    log.info({ req: { headers: { "ondo-sign": SIGN, "ondo-key-id": KEY_ID } } }, "rest");
    log.info({ headers: { "ONDO-SIGN": SIGN, "ONDO-KEY-ID": KEY_ID } }, "rest");
    log.info({ args: { key: KEY_ID, sign: SIGN, time: "1765180800000" } }, "ws");
    log.info({ msg: { args: { key: KEY_ID, sign: SIGN } } }, "ws");
    log.info({ result: { signature: SIGN, sign: SIGN, secret: SECRET, apiSecret: SECRET } }, "s");
    const out = lines.join("");
    expect(lines).toHaveLength(5);
    expect(out).not.toContain(SIGN);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(KEY_ID);
    expect(out).toContain("[redacted]");
  });
});
