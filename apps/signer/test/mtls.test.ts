import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { postJson } from "@drift/runtime";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSignerApp } from "../src/app";
import type { VaultTransit } from "../src/vault";

// mTLS giữa api / engine và signer (DEC-42): cert client phải do CA nội bộ ký, và CN quyết định endpoint.

const dir = mkdtempSync(join(tmpdir(), "drift-mtls-"));
const run = (args: string[]) => {
  const r = spawnSync("openssl", args, { cwd: dir, stdio: "ignore" });
  if (r.status !== 0) throw new Error(`openssl ${args.join(" ")}`);
};
function issue(name: string, cn: string, ca: { key: string; crt: string }, server = false) {
  run([
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    `${name}.key`,
    "-subj",
    `/CN=${cn}`,
    "-out",
    `${name}.csr`,
  ]);
  if (server)
    writeFileSync(join(dir, `${name}.ext`), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
  run([
    "x509",
    "-req",
    "-in",
    `${name}.csr`,
    "-CA",
    ca.crt,
    "-CAkey",
    ca.key,
    "-CAcreateserial",
    "-days",
    "1",
    "-out",
    `${name}.crt`,
    ...(server ? ["-extfile", `${name}.ext`] : []),
  ]);
  return {
    cert: readFileSync(join(dir, `${name}.crt`), "utf8"),
    key: readFileSync(join(dir, `${name}.key`), "utf8"),
  };
}

let app: FastifyInstance;
let url: string;
let caPem: string;
let client: Record<"api" | "engine" | "scheduler" | "rogue", { cert: string; key: string }>;

beforeAll(async () => {
  run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "ca.key",
    "-subj",
    "/CN=drift-internal-ca",
    "-days",
    "1",
    "-out",
    "ca.crt",
  ]);
  run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "rogue-ca.key",
    "-subj",
    "/CN=rogue-ca",
    "-days",
    "1",
    "-out",
    "rogue-ca.crt",
  ]);
  caPem = readFileSync(join(dir, "ca.crt"), "utf8");
  const ca = { key: "ca.key", crt: "ca.crt" };
  const server = issue("signer", "signer", ca, true);
  client = {
    api: issue("api", "api", ca),
    engine: issue("engine", "engine", ca),
    scheduler: issue("scheduler", "scheduler", ca),
    rogue: issue("rogue", "engine", { key: "rogue-ca.key", crt: "rogue-ca.crt" }),
  };
  app = buildSignerApp({
    pool: {} as pg.Pool,
    vault: {} as VaultTransit,
    rewardsVault: {} as VaultTransit,
    ondoVault: {} as VaultTransit,
    logLevel: "silent",
    tls: { ...server, ca: caPem },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  url = `https://localhost:${String(typeof addr === "object" && addr !== null ? addr.port : 0)}`;
});
afterAll(async () => {
  await app.close();
});

const call = (path: string, who: "api" | "engine" | "scheduler" | "rogue" | null) =>
  postJson(
    `${url}${path}`,
    {},
    {
      tls: who === null ? { cert: "", key: "", ca: caPem } : { ...client[who], ca: caPem },
      timeoutMs: 5000,
    },
  );

describe("signer mTLS", () => {
  it("lets only the engine sign and only the api create keys", async () => {
    expect((await call("/v1/sign", "api")).status).toBe(403);
    expect((await call("/v1/api-keys", "engine")).status).toBe(403);
    // Qua được kiểm tra caller, rồi bị từ chối vì body rỗng.
    expect((await call("/v1/sign", "engine")).status).toBe(400);
    expect((await call("/v1/api-keys", "api")).status).toBe(400);
  });

  it("lets only the api encrypt and the scheduler or api decrypt rewards tokens (#558)", async () => {
    expect((await call("/v1/rewards-tokens/encrypt", "scheduler")).status).toBe(403);
    expect((await call("/v1/rewards-tokens/encrypt", "engine")).status).toBe(403);
    expect((await call("/v1/rewards-tokens/decrypt", "engine")).status).toBe(403);
    // Qua được kiểm tra caller, rồi bị từ chối vì body rỗng.
    expect((await call("/v1/rewards-tokens/encrypt", "api")).status).toBe(400);
    expect((await call("/v1/rewards-tokens/decrypt", "scheduler")).status).toBe(400);
    // DEC-398: prod dùng chung cert api cho scheduler, nên CN api cũng giải mã được (vẫn không ký được).
    expect((await call("/v1/rewards-tokens/decrypt", "api")).status).toBe(400);
    // CN scheduler không được ký lệnh hay tạo key.
    expect((await call("/v1/sign", "scheduler")).status).toBe(403);
    expect((await call("/v1/api-keys", "scheduler")).status).toBe(403);
    expect(
      (await call("/v1/keys/00000000-0000-7000-8000-000000000000/verify", "scheduler")).status,
    ).toBe(403);
  });

  it("lets only the engine sign Ondo requests and only the api store, verify or delete Ondo keys (#674)", async () => {
    const id = "00000000-0000-7000-8000-000000000000";
    for (const who of ["api", "scheduler"] as const) {
      expect((await call("/v1/ondo/sign/rest", who)).status).toBe(403);
      expect((await call("/v1/ondo/sign/ws-login", who)).status).toBe(403);
    }
    for (const who of ["engine", "scheduler"] as const) {
      expect((await call("/v1/ondo/keys", who)).status).toBe(403);
      expect((await call(`/v1/ondo/keys/${id}/verify-sign`, who)).status).toBe(403);
      expect((await call(`/v1/ondo/keys/${id}/delete`, who)).status).toBe(403);
    }
    // Qua được kiểm tra caller, rồi bị từ chối vì body rỗng.
    expect((await call("/v1/ondo/sign/rest", "engine")).status).toBe(400);
    expect((await call("/v1/ondo/sign/ws-login", "engine")).status).toBe(400);
    expect((await call("/v1/ondo/keys", "api")).status).toBe(400);
    expect((await call(`/v1/ondo/keys/${id}/verify-sign`, "api")).status).toBe(400);
  });

  it("refuses clients without a certificate signed by the internal CA", async () => {
    await expect(call("/v1/sign", "rogue")).rejects.toThrow();
    await expect(call("/v1/sign", null)).rejects.toThrow();
  });
});
