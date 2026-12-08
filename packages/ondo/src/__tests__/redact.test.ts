import { describe, expect, it } from "vitest";

import { ONDO_REDACT_PATHS, redactOndoBody, redactOndoHeaders, scrubOndoText } from "../redact";

import { FAKE_KEY_ID, FAKE_SECRET } from "./fake-signer";

const SIG = "4ad7f7e0fbd13a7c4378d1f6363d6bbda8a61233b2eb18722dae2efe2f359e3d";

describe("Ondo redaction", () => {
  it("drops ONDO-SIGN, keeps the last 4 of ONDO-KEY-ID and leaves the timestamp", () => {
    expect(
      redactOndoHeaders({
        "ONDO-KEY-ID": FAKE_KEY_ID,
        "ONDO-TIMESTAMP": "1700000000000",
        "ONDO-SIGN": SIG,
        Accept: "application/json",
      }),
    ).toEqual([
      { name: "ONDO-KEY-ID", value: "••1234", redaction: "masked" },
      { name: "ONDO-TIMESTAMP", value: "1700000000000", redaction: "none" },
      { name: "ONDO-SIGN", value: null, redaction: "signature" },
      { name: "Accept", value: "application/json", redaction: "none" },
    ]);
  });

  it("scrubs secrets, key IDs and long hex out of free text", () => {
    const text = `IP addr 1.2.3.4 is not allowed for key ${FAKE_KEY_ID}; secret ${FAKE_SECRET}; sig ${SIG}`;
    const out = scrubOndoText(text);
    expect(out).not.toContain(FAKE_KEY_ID);
    expect(out).not.toContain(FAKE_SECRET);
    expect(out).not.toContain(SIG);
    expect(out).toContain("••1234");
  });

  it("redacts the WS login message: sign removed, key masked", () => {
    const login = JSON.stringify({
      op: "login",
      args: { key: FAKE_KEY_ID, time: "1700000000000", sign: SIG },
    });
    const out = redactOndoBody(login) ?? "";
    expect(out).not.toContain(SIG);
    expect(out).not.toContain(FAKE_KEY_ID);
    expect(out).toContain('"time":"1700000000000"');
  });

  it("lists pino paths for the Ondo auth headers and the login signature", () => {
    expect(ONDO_REDACT_PATHS).toEqual(
      expect.arrayContaining(['req.headers["ondo-sign"]', "args.sign", "*.secret", "*.signature"]),
    );
  });
});
