"use client";

import type { ReactNode } from "react";

import { NotFoundPage } from "@/features/public/components/not-found-page";
import { useFeatures } from "@/lib/queries";

/**
 * Hedge chỉ cho role team khi `HEDGE_ENABLED` bật (DEC-433): người khác thấy trang như không tồn tại; api cũng trả 404
 * nên không lách được bằng cách gọi thẳng.
 */
export function HedgeGate({ children }: { children: ReactNode }) {
  const features = useFeatures();
  if (features.isPending) return null;
  return features.data?.hedgeTeam === true ? <>{children}</> : <NotFoundPage signedIn />;
}
