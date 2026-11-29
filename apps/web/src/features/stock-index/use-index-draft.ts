"use client";

import { DECIMAL_STRING_PATTERN } from "@drift/shared";
import { useCallback, useState } from "react";

import { canAdd, thinnerSide, type SpotStock } from "./plan";
import { distribute, MAX_STOCKS, type IndexRow, type WeightMode } from "./weights";

// State của bước chọn mã (#613, bản phác màn 02): danh sách mã, chế độ tỉ trọng, mã người dùng tự gõ, Undo khi bỏ mã.

export interface IndexDraft {
  rows: IndexRow[];
  mode: WeightMode;
  autoFellBack: boolean;
  /** Mã vừa bỏ và danh sách trước khi bỏ (Undo). */
  undo: { ticker: string; rows: IndexRow[] } | null;
}

export function useIndexDraft(bySymbol: ReadonlyMap<string, SpotStock>) {
  const [draft, setDraft] = useState<IndexDraft>({
    rows: [],
    mode: "auto",
    autoFellBack: false,
    undo: null,
  });
  const depthOf = useCallback((s: string) => thinnerSide(bySymbol.get(s)), [bySymbol]);

  const apply = useCallback(
    (rows: IndexRow[], mode: WeightMode, undo: IndexDraft["undo"] = null) => {
      const d = distribute(rows, mode, depthOf);
      setDraft({ rows: d.rows, mode, autoFellBack: d.autoFellBack, undo });
    },
    [depthOf],
  );

  const actions = {
    /** Đặt cả danh sách (template). */
    setSymbols: (symbols: readonly string[]) => {
      apply(
        symbols.slice(0, MAX_STOCKS).map((symbol) => ({ symbol, weight: "", locked: false })),
        draft.mode,
      );
    },
    add: (symbol: string) => {
      const s = bySymbol.get(symbol);
      if (s === undefined || !canAdd(s)) return;
      if (draft.rows.length >= MAX_STOCKS || draft.rows.some((r) => r.symbol === symbol)) return;
      apply([...draft.rows, { symbol, weight: "", locked: false }], draft.mode);
    },
    remove: (symbol: string) => {
      const ticker = bySymbol.get(symbol)?.ticker ?? symbol;
      apply(
        draft.rows.filter((r) => r.symbol !== symbol),
        draft.mode,
        { ticker, rows: draft.rows },
      );
    },
    undo: () => {
      if (draft.undo === null) return;
      setDraft({ ...draft, rows: draft.undo.rows, undo: null });
    },
    /** Người dùng gõ / kéo tỉ trọng một mã. Auto / Equal: khoá mã đó, chia lại các mã khác khi số hợp lệ. */
    setWeight: (symbol: string, weight: string) => {
      const rows = draft.rows.map((r) =>
        r.symbol === symbol ? { ...r, weight, locked: draft.mode !== "own" || r.locked } : r,
      );
      if (draft.mode === "own" || !DECIMAL_STRING_PATTERN.test(weight.trim())) {
        setDraft({ ...draft, rows, undo: null });
        return;
      }
      apply(rows, draft.mode);
    },
    /** Bỏ "You set this": Auto / Equal chia lại cả mã này. */
    unlock: (symbol: string) => {
      apply(
        draft.rows.map((r) => (r.symbol === symbol ? { ...r, locked: false } : r)),
        draft.mode,
      );
    },
    setMode: (mode: WeightMode) => {
      // Từ My own sang Auto / Equal: bắt đầu lại, không mã nào khoá. Giữa Auto và Equal: giữ mã người dùng đã gõ.
      const rows =
        draft.mode === "own" && mode !== "own"
          ? draft.rows.map((r) => ({ ...r, locked: false }))
          : draft.rows;
      apply(rows, mode);
    },
  };
  return { draft, ...actions };
}
