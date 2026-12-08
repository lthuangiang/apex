import {
  ONDO_SIGNATURE_PATTERN,
  type OndoRestSignInput,
  type OndoSigner,
  type OndoWsLoginSignInput,
} from "@drift/ondo";
import { postJson, type ClientTls } from "@drift/runtime";
import { z } from "zod";

import type { Fence } from "./gateway";
import { NotSentError } from "./http-gateway";

// `OndoSigner` thật của engine (DEC-421, issue #674): nhờ signer ký qua mTLS (CN `engine`, chỉ engine được ký Ondo).
// Engine không bao giờ cầm secret Ondo; chỉ gửi input có cấu trúc + fencing và nhận chữ ký hex. Signer dựng chuỗi cần ký
// bằng chính helper của `@drift/ondo`. Lỗi thì ném `NotSentError` (Ondo chưa nhận gì), cùng mã với đường ký SoDEX.
// OndoGateway (P4, #675) tạo một signer cho mỗi account Ondo đang chạy.

export interface HttpOndoSignerOptions {
  /** id dòng `ondo_accounts`. */
  ondoAccountId: string;
  /** Key ID Ondo (header `ONDO-KEY-ID`): không phải secret. */
  keyId: string;
  /** Fencing hiện tại của shard đang chạy account này. */
  fence: () => Fence;
  timeoutMs?: number;
}

const signatureSchema = z.object({ signature: z.string().regex(ONDO_SIGNATURE_PATTERN) });

export function httpOndoSigner(
  baseUrl: string,
  tls: ClientTls | undefined,
  options: HttpOndoSignerOptions,
): OndoSigner {
  const base = baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 5000;

  const sign = async (path: string, input: object): Promise<string> => {
    const { shard, epoch } = options.fence();
    let res;
    try {
      res = await postJson(
        `${base}${path}`,
        { ondoAccountId: options.ondoAccountId, shard, epoch, ...input },
        { tls, timeoutMs },
      );
    } catch {
      throw new NotSentError("signer_unavailable");
    }
    if (res.status === 422) throw new NotSentError("key_unusable");
    if (res.status === 404) throw new NotSentError("key_not_active");
    if (res.status === 409) throw new NotSentError("stale_epoch");
    if (res.status !== 200) throw new NotSentError("signer_unavailable");
    const parsed = signatureSchema.safeParse(res.json);
    if (!parsed.success) throw new NotSentError("signer_unavailable");
    return parsed.data.signature;
  };

  return {
    keyId: options.keyId,
    signRest: (input: OndoRestSignInput) =>
      sign("/v1/ondo/sign/rest", {
        timestamp: input.timestamp,
        method: input.method,
        path: input.path,
        body: input.body,
      }),
    signWsLogin: (input: OndoWsLoginSignInput) =>
      sign("/v1/ondo/sign/ws-login", { time: input.time }),
  };
}
