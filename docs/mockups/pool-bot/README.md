# Pool Bot (team only, Ondo Perps): bản phác đã duyệt

Người dùng duyệt ngày 2026-12-12 (DEC-446, Feature #756). Bản phác là prototype dựng trong app thật (branch tạm, không merge), chụp bằng layout test với API giả. Dữ liệu trong ảnh là **dữ liệu mẫu**. Bản code ở P3 (#759) nối vào API thật của P2 (`packages/shared/src/api/pool.ts`); câu mới nằm trong `_pendingReview` của `apps/web/messages/en.json`.

| Ảnh | Màn |
|---|---|
| `proto-new-1440.png`, `proto-new-390.png` | `/bots/new/pool_maker`: Exchange khoá ở Ondo Perps; Contract (`OndoMarketPicker`); khối Levels (1–3 bậc: Mid ± bps, chip band, Bid / Ask USD, Orders 1–5, Refills / hour, Add / Remove, dòng tổng "x of 10 orders per side", lỗi theo quy tắc shared); "Where your levels sit" (sổ Ondo trực tiếp, YOU · L1·2 trên từng lệnh con, vạch 5 / 10 / 25 bps); Max inventory, Leverage, Pull quotes on fast moves, When to stop; bảng market Ondo; Before it starts |
| `proto-agent-1440.png`, `proto-agent-390.png` | `/agent/:botId`: ô Rewards "Not available · check on Ondo Perps"; thẻ số liệu (khối `volumeMaker`); Levels now (một dòng mỗi bậc × phía, trạng thái như "Paused · refill cap" + giờ chạy lại); Your share of the book (đo trên sổ, ghi rõ không phải ước tính thưởng); Live quotes Ondo có YOU · L1·2 và vạch band; Fills; Decisions; Configuration (dòng cho từng bậc, Refills / hour) |

**Khác bản phác khi code (P3), theo review và API thật:**

- Thẻ số liệu bỏ "Quotes blocked as self-trades" (Pool không chặn self-trade, số luôn 0) và mục tiêu khối lượng; Inventory có đơn vị base và USD theo giá giữa ("0.07 US500 · 496 USD").
- "In band, 24 h" khi bot chạy chưa đủ 24 giờ có mẫu: số % kèm dòng nhỏ "last {h} h" (`inBandHours`).
- Nhãn YOU · L1·2 trên Live quotes ghép theo phía + giá với lệnh con của `GET /bots/:id/pool` (clOrdID thật là hash, không đọc được bậc).
- Thêm trạng thái bậc ngoài "Paused · refill cap": "Pulled · fast move", "At max inventory", "Waiting for margin", "Waiting for the book", "Stopped"; dòng lệnh đóng khi chạm Max inventory.
- Thẻ Strategy Lab "Pool Bot" kiểu thẻ Hedge (nhãn Team, New), chỉ khi `features.poolTeam`.
