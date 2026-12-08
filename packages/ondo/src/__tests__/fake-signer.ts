import { createHmac } from "node:crypto";

import {
  ondoRestSignPayload,
  ondoWsLoginPayload,
  type OndoRestSignInput,
  type OndoSigner,
  type OndoWsLoginSignInput,
} from "../signer";

// Signer GIẢ chỉ dùng trong test (issue #673): secret là chuỗi giả, không bao giờ là key thật. Bản thật là signer
// service ở P3 (#674).

export const FAKE_KEY_ID = "ondoKeyId_TESTONLY1234";
export const FAKE_SECRET = "ondoApiSecret_NOT_A_REAL_SECRET";

export function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(Buffer.from(message, "utf8"))
    .digest("hex");
}

export class FakeOndoSigner implements OndoSigner {
  readonly keyId = FAKE_KEY_ID;
  readonly restCalls: OndoRestSignInput[] = [];
  readonly wsCalls: OndoWsLoginSignInput[] = [];
  /** Đặt để giả signer lỗi / trả chữ ký sai dạng. */
  fail: "throw" | "bad_signature" | null = null;

  signRest(input: OndoRestSignInput): Promise<string> {
    this.restCalls.push(input);
    if (this.fail === "throw") return Promise.reject(new Error("signer unavailable"));
    if (this.fail === "bad_signature") return Promise.resolve("not-hex");
    return Promise.resolve(hmacHex(FAKE_SECRET, ondoRestSignPayload(input)));
  }

  signWsLogin(input: OndoWsLoginSignInput): Promise<string> {
    this.wsCalls.push(input);
    if (this.fail === "throw") return Promise.reject(new Error("signer unavailable"));
    if (this.fail === "bad_signature") return Promise.resolve("not-hex");
    return Promise.resolve(hmacHex(FAKE_SECRET, ondoWsLoginPayload(input)));
  }
}
