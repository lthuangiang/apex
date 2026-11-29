import { NewIndexPage } from "@/features/stock-index";

// Tạo Stock Index (#613). `?template=` điền sẵn mã của template (chỉ mã đang giao dịch trên spot).
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ template?: string }>;
}) {
  const { template } = await searchParams;
  return <NewIndexPage template={typeof template === "string" ? template : null} />;
}
