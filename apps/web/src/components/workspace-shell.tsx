"use client";

import { BotState, botListSchema } from "@drift/shared";
import { AppShell, LiveBadge, type MobileNav, type NavItem } from "@drift/ui";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  BrainCircuit,
  Bot,
  Bug,
  ChartNoAxesColumn,
  ChevronDown,
  Ellipsis,
  Eye,
  House,
  Clock,
  Coins,
  FlaskConical,
  Gift,
  LayoutDashboard,
  Network,
  ListOrdered,
  Newspaper,
  OctagonX,
  Settings,
  ShieldAlert,
  Sparkles,
  Star,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { BetaChip } from "@/features/bots/components/beta-chip";
import {
  MobileNotificationBell,
  MobileNotificationsButton,
  NotificationBell,
} from "@/features/notifications/components/notification-panel";
import { NotificationToasts } from "@/features/notifications/components/notification-toast";
import { api } from "@/lib/api";
import { formatDateTime, shortAddress } from "@/lib/format";
import { useFeatures, useMe, useSodexConnection, useNotifications } from "@/lib/queries";

import { SignOutButton } from "./sign-out";

// Khung workspace theo artboard Main (SCREENS.md mục 8): sidebar thẻ nổi, Emergency ở cuối sidebar,
// cụm trạng thái nằm bên phải hàng tiêu đề của mỗi trang. Builder Revenue và Users chỉ hiện với role `team`.

const ITEMS = [
  ["overview", "/", LayoutDashboard, "main"],
  // SoDEX rewards (DEC-397, #548): vị trí 2 khi công tắc `sodexRewards` bật; khi đó Portfolio xuống nhóm dưới, ngay trên
  // Settings. Tắt thì mục này không có và Portfolio giữ vị trí 2 như cũ.
  ["rewards", "/rewards", Gift, "main"],
  ["portfolio", "/portfolio", Wallet, "main"],
  // Trading Agent luôn ở vị trí thứ 3 (DEC-108), dù AI Desk có bật hay không.
  ["agent", "/agent", Bot, "main"],
  ["desk", "/desk", BrainCircuit, "main"],
  // Signal Research (BETA, #423): ngay sau AI Desk; chỉ team và tài khoản team bật cờ `signal_research`.
  ["signalResearch", "/signal-research", Newspaper, "main"],
  ["bots", "/bots", FlaskConical, "main"],
  ["orders", "/orders", ListOrdered, "main"],
  ["risk", "/risk", ShieldAlert, "main"],
  // Nhóm "Copy Trading" đứng cuối khối main, ngay trước TEAM (DEC-181, thay vị trí "ngay sau
  // Strategy Lab" của DEC-163), để không có khoảng trống giữa Following và Execution & Orders. Chỉ khi bật AI Desk.
  ["traders", "/traders", Star, "main"],
  ["following", "/following", Eye, "main"],
  ["analyst", "/analyst", Sparkles, "main"],
  ["revenue", "/admin/builder-revenue", Coins, "team"],
  ["users", "/admin/users", Users, "team"],
  ["stats", "/admin/stats", BarChart3, "team"],
  // Bot Monitor (tên cũ Ops, DEC-288); /admin/ops chuyển hẳn sang đây.
  ["ops", "/admin/bot-monitor", Activity, "team"],
  // Market hours (DEC-283): ngay sau Bot Monitor.
  ["marketHours", "/admin/market-hours", Clock, "team"],
  // System Architecture Diagram: ngay dưới Market hours.
  ["architecture", "/admin/architecture", Network, "team"],
  // SoDEX Debugger (docs/mockups/sodex-debugger).
  ["sodexDebugger", "/admin/sodex-debugger", Bug, "team"],
  // Signal Analysis (#233): ngay dưới SoDEX Debugger, mục cuối của TEAM.
  ["signalAnalysis", "/admin/signal-analysis", ChartNoAxesColumn, "team"],
  ["settings", "/settings", Settings, "secondary"],
] as const satisfies readonly (readonly [
  string,
  string,
  LucideIcon,
  "main" | "team" | "secondary",
])[];

export type WorkspaceKey = (typeof ITEMS)[number][0];

const COPY_ITEMS: ReadonlySet<WorkspaceKey> = new Set(["traders", "following"]);

// Chỉ role `team`; api vẫn tự kiểm tra role (DEC-64).
const TEAM_ONLY: ReadonlySet<WorkspaceKey> = new Set([
  "revenue",
  "users",
  "stats",
  "ops",
  "marketHours",
  "architecture",
  "sodexDebugger",
  "signalAnalysis",
]);

export function WorkspaceShell({
  current,
  isTeam,
  children,
}: {
  current: WorkspaceKey;
  isTeam: boolean;
  children: ReactNode;
}) {
  const t = useTranslations("common.nav");
  const tc = useTranslations("common");
  // AI Desk chỉ hiện khi team bật cho tài khoản; khi bật, AI Analyst gộp vào tab Your bots (DEC-105).
  const features = useFeatures().data;
  const desk = features?.aiDesk === true;
  // #423: Signal Research (BETA): API trả true cho role team và tài khoản có cờ.
  const research = features?.signalResearch === true;
  // DEC-397: công tắc toàn hệ thống, giống nhau cho mọi user.
  const rewards = features?.sodexRewards === true;
  const navItems: NavItem[] = ITEMS.filter(
    ([key]) =>
      (!TEAM_ONLY.has(key) || isTeam) &&
      (key === "desk"
        ? desk
        : key === "analyst"
          ? !desk
          : key === "signalResearch"
            ? research
            : key === "rewards"
              ? rewards
              : true),
  )
    .filter(([key]) => desk || !COPY_ITEMS.has(key))
    .map(([key, href, Icon, group]) => ({
      key,
      label: t(key),
      href,
      icon: <Icon aria-hidden="true" size={20} />,
      current: key === current,
      // Portfolio nằm trước Settings trong ITEMS nên nhóm dưới giữ đúng thứ tự Portfolio · Settings.
      group: rewards && key === "portfolio" ? ("secondary" as const) : group,
      ...(COPY_ITEMS.has(key) ? { section: t("sections.copy") } : {}),
      // #423: chip Beta dùng chung của app (PM review #428).
      ...(key === "signalResearch" ? { badge: <BetaChip bare /> } : {}),
      ...(key === "rewards" ? { badge: <NewChip /> } : {}),
    }));
  const byKey = (key: WorkspaceKey) => navItems.find((i) => i.key === key);
  const pick = (keys: readonly WorkspaceKey[]) =>
    keys.flatMap((k) => {
      const item = byKey(k);
      return item === undefined ? [] : [item];
    });
  // Bottom nav mobile (artboard Mobile-Home): Home · Portfolio · Agent (nổi) · Strategy · More. Bật AI Desk (mặc định)
  // thì AI Desk thay Portfolio, Portfolio vào More (DEC-208).
  const second: WorkspaceKey = desk ? "desk" : "portfolio";
  const mobileNav: MobileNav = {
    items: pick(["overview", second, "agent", "bots"]).map((item) => ({
      ...item,
      label:
        item.key === "desk"
          ? t("desk")
          : t(`mobile.${item.key as "overview" | "portfolio" | "agent" | "bots"}`),
      icon: item.key === "overview" ? <House aria-hidden="true" size={22} /> : item.icon,
    })),
    featuredKey: "agent",
    more: {
      label: t("mobile.more"),
      icon: <Ellipsis aria-hidden="true" size={22} />,
      // Cùng thứ tự với sidebar (DEC-181); Settings và các mục TEAM giữ nguyên vị trí.
      // Rewards bật (DEC-397): Rewards đứng đầu, Portfolio xuống ngay trên Settings như sidebar; thanh dưới giữ nguyên.
      items: pick([
        ...(rewards ? ["rewards" as const] : [desk ? ("portfolio" as const) : ("desk" as const)]),
        "signalResearch",
        "orders",
        "risk",
        "traders",
        "following",
        "analyst",
        ...(rewards && desk ? ["portfolio" as const] : []),
        "settings",
        "revenue",
        "users",
        "stats",
        "ops",
        "marketHours",
        "architecture",
        "sodexDebugger",
        "signalAnalysis",
      ]),
      footer: <MoreFooter />,
    },
  };
  return (
    <AppShell
      mobileNav={mobileNav}
      brand={
        <span className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex size-9 items-center justify-center rounded-[11px] bg-accent text-white"
          >
            <BrandMark />
          </span>
          {/* Không còn tagline dưới tên (DEC-149). */}
          <span className="text-lg font-extrabold tracking-[-0.01em]">{tc("brand")}</span>
        </span>
      }
      navItems={navItems}
      headerExtras={<StatusCluster />}
      sidebarFooter={<EmergencyCard />}
      navLabel={t("label")}
      teamLabel={t("team")}
      skipLinkLabel={t("skip")}
      renderLink={({ children, ...props }) => <Link {...props}>{children}</Link>}
    >
      {children}
      <NotificationToasts />
    </AppShell>
  );
}

/** Chip "New" của mục Rewards (DEC-397), cùng kiểu chip `BetaChip`. */
function NewChip() {
  const t = useTranslations("rewards");
  return (
    <span className="inline-flex flex-none items-center rounded-full bg-accent-tint px-2 py-0.5 text-[11px] font-extrabold whitespace-nowrap text-accent-ink">
      {t("newChip")}
    </span>
  );
}

/** Logo DeskLabs: chữ D lồng hai vạch sổ lệnh (DEC-153). */
function BrandMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-full" aria-hidden="true">
      <path
        d="M6.5 5h5.2a7 7 0 0 1 0 14H6.5z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinejoin="round"
      />
      <rect x="9.6" y="9" width="4.6" height="2" rx="1" fill="currentColor" />
      <rect x="9.6" y="13" width="3.2" height="2" rx="1" fill="currentColor" opacity="0.7" />
    </svg>
  );
}

/**
 * Thẻ Emergency cuối sidebar: dẫn tới luồng Halt all ở Risk Center (người dùng xem lại trước khi chạy).
 * Không có bot nào đang chạy (hoặc chưa biết): thu lại thành một dòng nhạt (UI_REVIEW J8).
 */
function EmergencyCard() {
  const t = useTranslations("overview.emergency");
  const bots = useQuery({
    queryKey: ["bots"],
    queryFn: () => api("GET", "/api/v1/bots", botListSchema),
    staleTime: 5_000,
  });
  const running = (bots.data?.items ?? []).some((b) => b.state === BotState.running);
  if (!running) {
    return (
      <Link
        href="/risk#halt"
        // Cùng lề, cỡ icon (20 px) và cỡ chữ với các mục nav; màu đỏ nhạt để vẫn nhận ra là nút khẩn cấp.
        className="flex min-h-tap items-center gap-3 rounded-control px-3 text-sm font-semibold text-neg-ink no-underline hover:bg-neg-soft"
      >
        <OctagonX aria-hidden="true" size={20} />
        {t("cta")}
      </Link>
    );
  }
  return (
    <div className="flex flex-col gap-2.5 rounded-[16px] border border-neg-border bg-neg-soft p-3.5">
      <span className="text-xs font-bold tracking-[0.04em] text-neg-deep uppercase">
        {t("title")}
      </span>
      <span className="text-[13px] leading-[1.45] text-neg-text">{t("body")}</span>
      <Link
        href="/risk#halt"
        className="flex min-h-tap items-center justify-center gap-2 rounded-control border-[1.5px] border-neg bg-surface text-sm font-bold text-neg-ink no-underline"
      >
        <OctagonX aria-hidden="true" size={18} />
        {t("cta")}
      </Link>
    </div>
  );
}

/**
 * Chip "Updated …" riêng của trang (ví dụ "Positions updated 14:02:09", artboard Portfolio): thay chip
 * "Updated Xs ago" chung, không thêm chip thứ hai (UI_REVIEW E1.1).
 */
export const PageUpdatedContext = createContext<PageUpdated | null>(null);
/** `label` nhận chuỗi tương đối ("12s ago"); thời điểm tuyệt đối nằm ở tooltip (UI_REVIEW J8). */
export interface PageUpdated {
  label: (ago: string) => string;
  at: string;
}

/**
 * Cụm đầy đủ (account, LIVE, SoDEX, Updated, chuông, avatar) chỉ ở Overview như artboard Main; các trang
 * khác có LIVE, trạng thái SoDEX, chip riêng của trang và chuông (artboard Portfolio, Agent, Bots…; NT-InApp).
 */
export const FullClusterContext = createContext(false);
/** Trang của bài thử tiền giả: không hiện chip LIVE · MAINNET (DEC-105). */
export const PaperPageContext = createContext(false);
/** Trang của bot chạy trên sàn khác SoDEX (Ondo Perps, #678): không hiện chip "SoDEX not connected". */
export const SodexOptionalContext = createContext(false);

/**
 * Cụm bên phải hàng tiêu đề: account, LIVE · MAINNET, trạng thái SoDEX, thời điểm cập nhật,
 * chuông thông báo, avatar (email + Sign out). Mọi giá trị lấy từ backend.
 */
function StatusCluster() {
  const t = useTranslations("common.shell");
  const tb = useTranslations("common.badges");
  const conn = useSodexConnection();
  const pageUpdated = useContext(PageUpdatedContext);
  const full = useContext(FullClusterContext);
  const paper = useContext(PaperPageContext);
  const sodexOptional = useContext(SodexOptionalContext);
  // Key hết hạn hoặc không ký được (UI_REVIEW H1): không ghi "SoDEX connected".
  const keyStatus = conn.data?.connection?.apiKey?.status;
  const keyBad = keyStatus === "unusable" || keyStatus === "expired";
  // Một query dùng chung (cùng key, cùng poll 15 s) cho chuông, toast và sheet More.
  const notes = useNotifications();
  const c = conn.data?.connection ?? null;
  const unread = notes.data?.unread ?? 0;

  return (
    <>
      {c === null || !full ? null : <AccountSwitch address={c.address} />}
      {paper ? null : <LiveBadge label={tb("live")} className="h-8 px-3" />}
      {!conn.isSuccess ||
      (sodexOptional && c?.status !== "connected" && !keyBad) ? null : keyBad ? (
        <Link
          href="/settings"
          className="inline-flex h-8 items-center gap-2 rounded-full border border-warn-bar bg-warn-bg px-3 text-[13px] font-semibold text-warn no-underline"
        >
          <span aria-hidden="true" className="size-2 rounded-full bg-warn-bar" />
          {t("sodexKeyRenew")}
        </Link>
      ) : (
        <span className="inline-flex h-8 items-center gap-2 rounded-full border border-border bg-surface px-3 text-[13px] font-semibold text-ink-2">
          <span
            aria-hidden="true"
            className={`size-2 rounded-full ${
              c?.status === "connected"
                ? "bg-pos-dot ring-[3px] ring-pos-bg"
                : c?.status === "connecting"
                  ? "bg-warn-bar"
                  : "bg-neg"
            }`}
          />
          {c?.status === "connected"
            ? t("sodexConnected")
            : c?.status === "connecting"
              ? t("sodexConnecting")
              : t("sodexNotConnected")}
        </span>
      )}
      {pageUpdated !== null ? (
        <PageUpdatedChip {...pageUpdated} />
      ) : c === null || !full ? null : (
        <UpdatedAgo at={conn.dataUpdatedAt} />
      )}
      {/* Chuông ở mọi trang (artboard NT-InApp), mở panel thông báo (docs/NOTIFICATIONS.md mục 7). */}
      <NotificationBell unread={unread} />
      {full ? <AccountMenu /> : null}
    </>
  );
}

/** Số giây kể từ `at`, cập nhật mỗi 5 s. */
function useAgeSeconds(at: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => {
      setNow(Date.now());
    }, 5_000);
    return () => {
      clearInterval(id);
    };
  }, []);
  return Math.max(0, Math.round((now - at) / 1000));
}

/** Chuông ở hàng tiêu đề điện thoại; cùng query `useNotifications` với chuông desktop và toast. */
export function MobileBell() {
  const notes = useNotifications();
  return <MobileNotificationBell unread={notes.data?.unread ?? 0} />;
}

/**
 * Trạng thái gọn cho hàng tiêu đề mobile (artboard Mobile-Home, M-Portfolio): chip LIVE nhỏ cạnh tiêu đề và
 * dòng "● SoDEX · 12s ago" dưới tiêu đề. Chọn account, avatar nằm trong sheet More; chuông ở cả hàng tiêu đề lẫn More.
 */
export function MobileLiveChip() {
  const tb = useTranslations("common.badges");
  const paper = useContext(PaperPageContext);
  if (paper) return null;
  return <LiveBadge label={tb("liveShort")} className="h-[26px] shrink-0 px-2.5 text-[11px]" />;
}

export function MobileSodexStatus() {
  const t = useTranslations("common.shell");
  const conn = useSodexConnection();
  const s = useAgeSeconds(conn.dataUpdatedAt);
  const sodexOptional = useContext(SodexOptionalContext);
  if (!conn.isSuccess) return null;
  const keyStatus = conn.data.connection?.apiKey?.status;
  const keyBad = keyStatus === "unusable" || keyStatus === "expired";
  const status = conn.data.connection?.status;
  if (sodexOptional && status !== "connected" && !keyBad) return null;
  const label = keyBad
    ? t("sodexKeyRenew")
    : status === "connected"
      ? s < 60
        ? t("sodexAgoSeconds", { n: s })
        : s < 3600
          ? t("sodexAgoMinutes", { n: Math.floor(s / 60) })
          : t("sodexAgoHours", { n: Math.floor(s / 3600) })
      : status === "connecting"
        ? t("sodexConnecting")
        : t("sodexNotConnected");
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted tabular-nums">
      <span
        aria-hidden="true"
        className={`size-[7px] rounded-full ${keyBad ? "bg-warn-bar" : status === "connected" ? "bg-pos-dot" : status === "connecting" ? "bg-warn-bar" : "bg-neg"}`}
      />
      {label}
    </span>
  );
}

/** Cuối sheet More (mobile): account SoDEX, thông báo, email + Sign out. */
function MoreFooter() {
  const t = useTranslations("common.shell");
  const conn = useSodexConnection();
  const notes = useNotifications();
  const me = useMe();
  const c = conn.data?.connection ?? null;
  const unread = notes.data?.unread ?? 0;
  return (
    <>
      {c === null ? null : (
        <Link
          href="/settings"
          className="flex min-h-tap items-center gap-3 rounded-control px-3 text-sm font-semibold text-ink-2 no-underline"
        >
          <span className="font-bold text-ink">{t("mainAccount")}</span>
          <span className="text-muted tabular-nums">{shortAddress(c.address)}</span>
        </Link>
      )}
      <MobileNotificationsButton unread={unread} />
      {me.data === undefined ? null : (
        <span className="truncate px-3 text-sm text-ink-2" title={me.data.email}>
          {me.data.email}
        </span>
      )}
      <SignOutButton />
    </>
  );
}

/** "12s ago" / "3m ago" / "2h ago" từ số giây. */
function useAgo(at: number): string {
  const t = useTranslations("common.shell");
  const s = useAgeSeconds(at);
  return s < 60
    ? t("agoSeconds", { n: s })
    : s < 3600
      ? t("agoMinutes", { n: Math.floor(s / 60) })
      : t("agoHours", { n: Math.floor(s / 3600) });
}

/** Chip thời điểm riêng của trang: chữ tương đối, giờ tuyệt đối ở tooltip (UI_REVIEW J8). */
function PageUpdatedChip({ label, at }: PageUpdated) {
  const ago = useAgo(Date.parse(at));
  return (
    <span
      title={formatDateTime(at)}
      className="hidden h-8 items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-[13px] font-medium text-muted tabular-nums lg:inline-flex"
    >
      <Clock aria-hidden="true" size={14} />
      <time dateTime={at}>{label(ago)}</time>
    </span>
  );
}

/** "Updated 12s ago": thời điểm DRIFT đọc lại trạng thái SoDEX gần nhất. */
function UpdatedAgo({ at }: { at: number }) {
  const t = useTranslations("common.shell");
  const s = useAgeSeconds(at);
  const label =
    s < 60
      ? t("updatedSeconds", { n: s })
      : s < 3600
        ? t("updatedMinutes", { n: Math.floor(s / 60) })
        : t("updatedHours", { n: Math.floor(s / 3600) });
  return (
    <span
      title={formatDateTime(at)}
      className="hidden h-8 items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-[13px] font-medium text-muted tabular-nums lg:inline-flex"
    >
      <Clock aria-hidden="true" size={14} />
      <time dateTime={new Date(at).toISOString()}>{label}</time>
    </span>
  );
}

/** Menu bật/tắt dùng chung: đóng khi bấm ra ngoài hoặc nhấn Escape. */
function Popover({
  className = "",
  button,
  buttonLabel,
  buttonClassName,
  children,
}: {
  className?: string;
  button: ReactNode;
  /** Bỏ trống khi nút đã có chữ hiển thị (axe: label-content-name-mismatch). */
  buttonLabel?: string;
  buttonClassName: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className={`relative ${className}`}>
      <button
        type="button"
        {...(buttonLabel === undefined ? {} : { "aria-label": buttonLabel })}
        aria-expanded={open}
        aria-controls={id}
        className={buttonClassName}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {button}
      </button>
      {open ? (
        <div
          id={id}
          className="absolute top-full right-0 z-50 mt-2 flex w-64 flex-col gap-3 rounded-tile border border-border bg-surface p-4 shadow-lg"
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** "Main account ▾": một account SoDEX mỗi người dùng; menu hiện địa chỉ và lối vào SoDEX access. */
function AccountSwitch({ address }: { address: string }) {
  const t = useTranslations("common.shell");
  const ts = useTranslations("settings.tabs");
  return (
    <Popover
      className="hidden lg:block"
      buttonClassName="flex min-h-tap items-center gap-2.5 rounded-[14px] border border-border bg-surface px-3.5 text-sm font-semibold text-ink"
      button={
        <>
          <span
            aria-hidden="true"
            className="flex size-[26px] items-center justify-center rounded-lg bg-accent-tint text-xs font-extrabold text-accent"
          >
            {t("mainAccount").slice(0, 1)}
          </span>
          {t("mainAccount")}
          <ChevronDown aria-hidden="true" size={16} />
        </>
      }
    >
      <span className="flex flex-col gap-0.5">
        <span className="text-sm font-bold">{t("mainAccount")}</span>
        <span className="text-xs text-muted tabular-nums">{shortAddress(address)}</span>
      </span>
      <Link href="/settings" className="text-sm font-bold">
        {ts("access")}
      </Link>
    </Popover>
  );
}

/** Avatar: menu chứa email đang đăng nhập và Sign out. */
function AccountMenu() {
  const t = useTranslations("common.shell");
  const me = useMe();
  const initials = me.data === undefined ? "" : initialsOf(me.data.displayName ?? me.data.email);
  return (
    <Popover
      buttonClassName="flex size-11 items-center justify-center rounded-full bg-ink text-sm font-bold text-surface"
      // Chữ viết tắt chỉ để nhìn; tên của nút là "Account menu" qua chữ sr-only, không dùng aria-label
      // (axe label-content-name-mismatch khi aria-label khác chữ hiển thị).
      button={
        <>
          <span aria-hidden="true">{initials}</span>
          <span className="sr-only">{t("accountMenu")}</span>
        </>
      }
    >
      {me.data === undefined ? null : (
        <span className="flex min-w-0 flex-col gap-0.5">
          {me.data.displayName === null ? null : (
            <span className="truncate text-sm font-bold">{me.data.displayName}</span>
          )}
          <span className="truncate text-sm text-ink-2" title={me.data.email}>
            {me.data.email}
          </span>
        </span>
      )}
      <SignOutButton />
    </Popover>
  );
}

function initialsOf(name: string): string {
  const words =
    name
      .split("@")[0]
      ?.split(/[^A-Za-z]+/)
      .filter(Boolean) ?? [];
  const letters =
    words.length >= 2
      ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`
      : (words[0] ?? "").slice(0, 2);
  return letters.toUpperCase();
}
