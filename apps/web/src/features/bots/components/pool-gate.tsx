"use client";

import type { ReactNode } from "react";

import { NotFoundPage } from "@/features/public/components/not-found-page";
import { useFeatures } from "@/lib/queries";

/**
 * Pool Bot chỉ cho role team khi `POOL_BOT_ENABLED` + `ONDO_ENABLED` bật (`features.poolTeam`, DEC-447): người khác thấy
 * trang như không tồn tại; api cũng trả 404 nên không lách được bằng cách gọi thẳng (như Hedge).
 */
export function PoolGate({ children }: { children: ReactNode }) {
  const features = useFeatures();
  if (features.isPending) return null;
  return features.data?.poolTeam === true ? <>{children}</> : <NotFoundPage signedIn />;
}
