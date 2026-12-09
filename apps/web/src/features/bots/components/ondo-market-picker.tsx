"use client";

import type { OndoMarket } from "@drift/shared";
import { useTranslations } from "next-intl";
import { useMemo, type InputHTMLAttributes } from "react";

import { formatAmount, formatInteger, stepDecimals } from "@/lib/format";

import { ondoMarketItems } from "../pickers";

import { Picker } from "./picker";

// Ô chọn market Ondo Perps (#678): cùng ô tìm kiếm với market SoDEX (`MarketPicker`), danh sách lấy từ
// `GET /api/v1/team/venues/ondo/markets` (mọi market Ondo niêm yết, DEC-431). Market bị Ondo tắt hoặc đã có bot team giữ
// thì không chọn được (DEC-423 mục 6), chữ phụ ghi lý do; còn lại chữ phụ là giá khớp gần nhất.

export function OndoMarketPicker({
  markets,
  value,
  onChange,
  disabled,
  inputProps,
  loading = false,
}: {
  markets: readonly OndoMarket[];
  value: string;
  onChange: (market: string) => void;
  disabled?: boolean | undefined;
  /** id / aria-* do `Field` cấp cho ô nhập. */
  inputProps: InputHTMLAttributes<HTMLInputElement>;
  loading?: boolean;
}) {
  const t = useTranslations("createBot.marketPicker");
  const tOndo = useTranslations("createBot.ondoMarkets");
  const items = useMemo(
    () =>
      ondoMarketItems(markets, value, {
        popular: t("popular"),
        all: t("quote", { quote: "USD" }),
        taken: (m) =>
          m.takenBy === null
            ? undefined
            : m.takenBy.mine
              ? tOndo("takenMine", { name: m.takenBy.name ?? "" })
              : tOndo("takenTeammate"),
      }),
    [markets, value, t, tOndo],
  );
  const m = markets.find((x) => x.market === value);
  const info =
    m === undefined
      ? undefined
      : [
          m.last == null
            ? null
            : t("info.last", {
                price:
                  formatAmount(m.last, m.tickSize == null ? null : stepDecimals(m.tickSize))
                    ?.text ?? "",
              }),
          m.maxLeverage === null
            ? null
            : t("info.maxLeverage", { n: formatInteger(Math.floor(Number(m.maxLeverage))) }),
        ]
          .filter((x): x is string => x !== null)
          .join(" · ");
  return (
    <Picker
      items={items}
      value={value}
      onChange={onChange}
      disabled={disabled}
      inputProps={inputProps}
      placeholder={t("placeholder")}
      loading={loading}
      noMatch={(q) => t("noMatch", { q })}
      sheetTitle={t("sheetTitle")}
      info={info === "" ? undefined : info}
    />
  );
}
