# vTBD (sau v2.24.1)

PM đổi tên file theo tag khi người dùng gõ "release" (xem `docs/RELEASE.md` mục 2; số version để TBD). Danh sách tính từ tag `v2.24.1` (2026-11-29). Mục nào ghi **chưa merge** là việc đang làm: khi PR merge thì bỏ chữ đó và thêm số PR; PR không vào bản này thì xoá dòng.

## Cho người dùng (English, dùng được cho GitHub Release)

- Rebalancing and Stock Index bots: a sell order never asks for more tokens than the bot holds. This also applies to bots that are already running.
- Stock Index bots: "Sell and stop" in the Stop dialog sells your stocks in parts (once a minute, at most 25% of the buy side of each order book) and then stops the bot. It can take up to 24 hours; amounts below SoDEX's minimum order size stay as stock. Plain "Stop" still keeps your stocks.

Not financial advice. Past results are not a forecast.

## Kỹ thuật

- **Stock Index bản đầy đủ, phần chiến lược (#615 PR1, PR #626, chưa merge; Refs #612, DEC-410):** Rebalancing S6 thêm field tuỳ chọn `buyPlan` (mua theo lịch, dồn vào mã thiếu tỷ trọng), `rebalanceWhen` `new_money` / `never`, `dipWait` (1,5% / 72 giờ), giá vốn từng mã; S6 có `applyVersion` nên Edit không mua lại khoản đầu tư (chặn Edit / Start again của DEC-408 vẫn giữ; PM gỡ sau khi duyệt, Start again cần định nghĩa "chạy tiếp" trước). Config cũ chạy y hệt (test snapshot). **Đổi hành vi bot đang chạy:** lệnh bán của mọi bot Rebalancing đang chạy giờ không vượt số token đang giữ (trước đây có thể vượt khi bán gần hết một mã). Hết kế hoạch mua: `never` / `new_money` dừng `BUDGET_DONE` ("Buy plan finished"), threshold / schedule chạy tiếp. Câu "Order reduced" của lệnh mua theo kế hoạch thêm "Rest moves to the next buy.". Web chưa có form cho các field này (PR sau).

- **Stock Index "Sell and stop" (#615 PR2, PR #629, chưa merge; Refs #612, DEC-409):** api nhận `closePosition: true` khi Stop bot Stock Index (bot Spot khác bỏ qua như trước), `BotSummary.selling`; engine gửi `sellStop`, giữ `stopping` tới khi chiến lược bán xong (tối đa 24 giờ, quá hạn thì `stopped` + Needs attention + số chưa bán từng mã), miễn DEC-255 chỉ cho lệnh Spot bán tag `close:sell:` của bot đó; chiến lược bán dần mỗi 60 s ≤ 25% notional 10 mức phía mua; web hộp Stop hai lựa chọn và "Selling…". Không thêm reason code. Câu mới ở `_pendingReview`.

**Migration (chạy khi deploy):** không có.

**Biến môi trường mới:** không có.
