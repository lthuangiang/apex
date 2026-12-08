import { readFileSync } from "node:fs";

import { MemoryRateLimitStore, type FetchLike, type WebSocketLike } from "@drift/sodex";

import { ONDO_SANDBOX } from "../config";
import { OndoRestClient, type OndoRestOptions } from "../rest/client";

import { FakeOndoSigner } from "./fake-signer";

// Transport giả cho test (C14: unit test không gọi mạng).

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
}

export interface Call {
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

export type Reply =
  | { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }
  | { throws: Error };

export function fakeFetch(route: (call: Call) => Reply): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const f: FetchLike = (input, init) => {
    const url = new URL(input);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      if (typeof v === "string") headers[k] = v;
    }
    const call: Call = {
      url: input,
      path: `${url.pathname}${url.search}`,
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const reply = route(call);
    if ("throws" in reply) return Promise.reject(reply.throws);
    const text = reply.text ?? JSON.stringify(reply.json ?? { success: true });
    return Promise.resolve(
      new Response(text, { status: reply.status ?? 200, headers: reply.headers ?? {} }),
    );
  };
  return { fetch: f, calls };
}

export const SERVER_AHEAD_MS = 2_000;

/** Client sandbox với giờ máy giả, signer giả và `/status` trả giờ server sớm hơn máy 2 s. */
export function makeClient(
  route: (call: Call) => Reply,
  options: Partial<OndoRestOptions> & { startAt?: number } = {},
) {
  let now = options.startAt ?? Date.parse("2026-12-08T08:00:00Z");
  const clockNow = () => now;
  const signer = new FakeOndoSigner();
  const { fetch, calls } = fakeFetch((call) => {
    if (call.path === "/status") {
      return {
        json: {
          success: true,
          result: { marketStatus: "open", serverTime: now + SERVER_AHEAD_MS },
        },
      };
    }
    return route(call);
  });
  const client = new OndoRestClient({
    baseUrl: ONDO_SANDBOX.restUrl,
    rateLimit: new MemoryRateLimitStore(clockNow),
    bucketKey: "ondo:acct:test",
    signer,
    fetch,
    now: clockNow,
    ...options,
  });
  const apiCalls = () => calls.filter((c) => c.path !== "/status");
  return {
    client,
    signer,
    calls,
    apiCalls,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

/** Socket giả theo `WebSocketLike` của `@drift/sodex`. */
export class FakeSocket implements WebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  closed = false;
  readonly #listeners = new Map<string, ((event: never) => void)[]>();

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  #emit(type: string, event: unknown): void {
    for (const l of this.#listeners.get(type) ?? []) (l as (e: unknown) => void)(event);
  }

  serverOpen(): void {
    this.readyState = 1;
    this.#emit("open", {});
  }

  serverSend(message: unknown): void {
    this.#emit("message", {
      data: typeof message === "string" ? message : JSON.stringify(message),
    });
  }

  serverClose(): void {
    this.readyState = 3;
    this.#emit("close", { code: 1006 });
  }

  /** Message JSON đã gửi. */
  messages(): Record<string, unknown>[] {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}
