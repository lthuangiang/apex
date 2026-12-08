"use client";

import { UserRole } from "@drift/shared";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { PageHead } from "@/components/workspace";
import { WorkspaceShell } from "@/components/workspace-shell";
import { ConnectedApps } from "@/features/oauth";
import { useFeatures, useMe } from "@/lib/queries";

import { NotificationsTab } from "./notifications-tab";
import { OndoTab } from "./ondo-tab";
import { ProfileTab, TradingDefaultsTab } from "./profile-tabs";
import { SecurityTab } from "./security-tab";
import { SodexAccessTab } from "./sodex-access-tab";

// Các tab: SoDEX access · Security · Notifications · Trading defaults · Profile (SCREENS.md mục 8.5). "Ondo Perps" chỉ
// hiện khi `/features.ondoTeam` (role team và `ONDO_ENABLED` bật; DEC-421, #678); người khác không thấy gì.
const TABS = [
  "access",
  "ondo",
  "security",
  "notifications",
  "apps",
  "defaults",
  "profile",
] as const;

export function SettingsPage() {
  const t = useTranslations("settings");
  const tn = useTranslations("common.nav");
  const me = useMe();
  const ondo = useFeatures().data?.ondoTeam === true;
  const tabs = TABS.filter((k) => k !== "ondo" || ondo);
  // `?tab=notifications` từ nút chuông ở hàng tiêu đề.
  const initial = useSearchParams().get("tab");
  const [picked, setPicked] = useState<(typeof TABS)[number]>(
    TABS.find((k) => k === initial) ?? "access",
  );
  // `?tab=ondo` khi chưa biết / không có quyền: về SoDEX access, không lộ tab.
  const tab = tabs.includes(picked) ? picked : "access";

  return (
    <WorkspaceShell current="settings" isTeam={me.data?.role === UserRole.team}>
      <div className="flex flex-col gap-5">
        <PageHead title={t("title")} subtitle={t("subtitle")} />
        <div
          role="tablist"
          aria-label={t("tabs.label")}
          className="flex gap-1 self-start overflow-x-auto rounded-tile border border-border bg-surface p-1 max-w-full"
        >
          {tabs.map((key) => (
            <button
              key={key}
              id={`tab-${key}`}
              type="button"
              role="tab"
              aria-selected={tab === key}
              aria-controls={`panel-${key}`}
              onClick={() => {
                setPicked(key);
              }}
              className={`inline-flex min-h-10 flex-none items-center gap-2 rounded-control px-3.5 text-sm font-bold whitespace-nowrap ${tab === key ? "bg-ink text-surface" : "text-ink-2"}`}
            >
              {t(`tabs.${key}`)}
              {/* Khoảng trắng để tên đọc được là "Ondo Perps Team", không dính chữ. */}
              {key === "ondo" ? " " : null}
              {key === "ondo" ? (
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-extrabold ${tab === key ? "bg-surface text-ink" : "bg-ink text-surface"}`}
                >
                  {tn("team")}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {tab === "access" ? (
            <SodexAccessTab />
          ) : tab === "ondo" ? (
            <OndoTab />
          ) : tab === "security" ? (
            <SecurityTab />
          ) : tab === "notifications" ? (
            <NotificationsTab />
          ) : tab === "apps" ? (
            <ConnectedApps />
          ) : tab === "defaults" ? (
            <TradingDefaultsTab />
          ) : (
            <ProfileTab />
          )}
        </div>
      </div>
    </WorkspaceShell>
  );
}
