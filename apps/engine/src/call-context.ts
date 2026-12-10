import { newTraceId, withSodexCallContext } from "@drift/sodex";

// SoDEX Debugger (DEC-309): mọi lời gọi SoDEX trong một thao tác của bot (đặt, huỷ, đối soát…) mang
// botId, accountId và một traceId chung, để trang debugger nối được các lời gọi liên quan. Chỉ gắn ngữ cảnh, không đổi
// tham số hay kết quả.
// Cổng của mọi sàn (SoDEX, Ondo: SoDEX Debugger chỉ đọc ngữ cảnh của lời gọi SoDEX).
export function withBotCallContext<G extends object>(
  gateway: G,
  botId: string,
  accountId: string,
): G {
  return new Proxy(gateway, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]): unknown =>
        withSodexCallContext({ botId, accountId, traceId: newTraceId() }, () =>
          fn.apply(target, args),
        );
    },
  });
}
