import { createServer, type IncomingMessage, type Server } from "node:http";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { NotSentError } from "../src/http-gateway";
import { httpOndoSigner } from "../src/ondo-signer";

// #674 (DEC-421): OndoSigner của engine gửi input có cấu trúc + fencing tới signer và chỉ nhận chữ ký hex. Signer giả là
// một server HTTP cục bộ (mTLS và CN có test ở apps/signer).

const SIG = "679974770995b0a37e9e08c66255de1387835af53e0be25f1e54a956999fbbd8";
const ACCOUNT = "0195f000-0000-7000-8000-0000000000aa";

const state = {
  status: 200,
  reply: { signature: SIG } as unknown,
  calls: [] as { url: string; body: unknown }[],
};

let server: Server;
let base = "";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    void readBody(req).then((text) => {
      state.calls.push({ url: req.url ?? "", body: JSON.parse(text) as unknown });
      res.writeHead(state.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(state.reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${String(typeof addr === "object" && addr !== null ? addr.port : 0)}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  state.status = 200;
  state.reply = { signature: SIG };
  state.calls = [];
});

const signer = () =>
  httpOndoSigner(base, undefined, {
    ondoAccountId: ACCOUNT,
    keyId: "ondoKeyId_engineTest4f2a",
    fence: () => ({ shard: 2, epoch: 9 }),
  });

describe("httpOndoSigner", () => {
  it("sends the structured REST input with the fence and returns the hex signature", async () => {
    const s = signer();
    const sig = await s.signRest({
      timestamp: "1765180800000",
      method: "GET",
      path: "/v1/api_keys",
      body: "",
    });
    expect(sig).toBe(SIG);
    expect(state.calls).toEqual([
      {
        url: "/v1/ondo/sign/rest",
        body: {
          ondoAccountId: ACCOUNT,
          shard: 2,
          epoch: 9,
          timestamp: "1765180800000",
          method: "GET",
          path: "/v1/api_keys",
          body: "",
        },
      },
    ]);
    expect(s.keyId).toBe("ondoKeyId_engineTest4f2a");
  });

  it("signs the WS login with only the time", async () => {
    expect(await signer().signWsLogin({ time: "1765180800000" })).toBe(SIG);
    expect(state.calls[0]).toEqual({
      url: "/v1/ondo/sign/ws-login",
      body: { ondoAccountId: ACCOUNT, shard: 2, epoch: 9, time: "1765180800000" },
    });
  });

  it.each([
    [409, "stale_epoch"],
    [404, "key_not_active"],
    [422, "key_unusable"],
    [503, "signer_unavailable"],
    [400, "signer_unavailable"],
  ])("maps signer status %i to NotSentError %s", async (status, code) => {
    state.status = status;
    state.reply = { error: "x" };
    await expect(signer().signWsLogin({ time: "1765180800000" })).rejects.toEqual(
      new NotSentError(code as "stale_epoch"),
    );
  });

  it("refuses a malformed signature instead of sending it to Ondo", async () => {
    state.reply = { signature: "0xnot-hex" };
    await expect(signer().signWsLogin({ time: "1765180800000" })).rejects.toBeInstanceOf(
      NotSentError,
    );
  });

  it("reports an unreachable signer as not sent", async () => {
    const s = httpOndoSigner("http://127.0.0.1:1", undefined, {
      ondoAccountId: ACCOUNT,
      keyId: "ondoKeyId_x",
      fence: () => ({ shard: 0, epoch: 1 }),
      timeoutMs: 500,
    });
    await expect(s.signWsLogin({ time: "1765180800000" })).rejects.toEqual(
      new NotSentError("signer_unavailable"),
    );
  });
});
