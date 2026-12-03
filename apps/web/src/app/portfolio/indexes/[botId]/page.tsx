import { IndexDetailPage } from "@/features/account";

export default async function Page({ params }: { params: Promise<{ botId: string }> }) {
  const { botId } = await params;
  return <IndexDetailPage botId={botId} />;
}
