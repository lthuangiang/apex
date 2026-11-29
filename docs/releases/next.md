# vTBD (sau v2.24.0)

PM đổi tên file theo tag khi người dùng gõ "release" (xem `docs/RELEASE.md` mục 2; số version để TBD). Danh sách tính từ tag `v2.24.0` (2026-11-29). Mục nào ghi **chưa merge** là việc đang làm: khi PR merge thì bỏ chữ đó và thêm số PR; PR không vào bản này thì xoá dòng.

## Cho người dùng (English, dùng được cho GitHub Release)

- Rebalancing and Stock Index bots can't be edited or started again after they start for now. Pause and Resume work as before. To change settings or invest more, create a new bot.
- Rebalancing and Stock Index bots: a sell order never asks for more tokens than the bot holds. This also applies to bots that are already running.

Not financial advice. Past results are not a forecast.

## Kỹ thuật

- **Chặn tạm Edit và Start again cho bot Rebalancing / Stock Index đã chạy (DEC-408, PR chưa merge; Refs #615, #612):** S6 chưa có `applyVersion`, Edit dựng lại state bằng `initialState` nên bot mua lại cả khoản đầu tư. API từ chối tạo version mới cho bot `rebalancing` không phải draft (Edit, Review this run, AI Desk Apply / Switch back, MCP `draft_bot_change`): 409 `FEATURE_NOT_READY`, `details.reason = "rebalancing_edit_unavailable"`. Web ẩn Edit ở Strategy Lab, khoá nút ở Trading Agent kèm lý do, `/bots/:id/edit` hiện câu thay form. Start again bot đã dừng cũng chặn (`newRunVersion` dựng state mới): 409 `FEATURE_NOT_READY`, `details.reason = "rebalancing_start_again_unavailable"`; Trading Agent khoá nút kèm câu. Pause / Resume giữ nguyên. Không đổi engine. Câu mới ở `_pendingReview`.

- **Dữ liệu thị trường SoDEX Wealth (#614, PR #623, chưa merge; Refs #612):** đọc `GET /api/v1/wealth/markets` (có trong tài liệu SoDEX: Wealth API › Markets › Market board; allowlist GET, weight 20). Cache 5 phút, single-flight, dùng chung cho `/markets/us` (dòng quỹ và token quỹ, trường mới `quote`, optional) và `/wealth/me` (holdings, `quote`); hết ngân sách giữ bản cũ ≤ 30 phút (gộp vào `wealthReadAt` / `wealthStale`). APY chỉ khi SoDEX ghi `yieldStatus = "ready"` (quỹ lợi suất); `apy7d` của quỹ thường bị bỏ; `dayVolume` không đọc. Web US Market + My Wealth: cột 1M / 1Y return, Dividend yield, APY (khi có), Market session, Source (nguồn + thời điểm); bỏ câu "DeskLabs shows no yield or return figures". Câu mới ở `_pendingReview`. Thêm khoảng **4 weight / phút** (công thức `docs/DEPLOY.md` mục 2.24).

- **Stock Index bản đầy đủ, phần chiến lược (#615 PR1, PR #626, chưa merge; Refs #612, DEC-410):** Rebalancing S6 thêm field tuỳ chọn `buyPlan` (mua theo lịch, dồn vào mã thiếu tỷ trọng), `rebalanceWhen` `new_money` / `never`, `dipWait` (1,5% / 72 giờ), giá vốn từng mã; S6 có `applyVersion` nên Edit không mua lại khoản đầu tư (chặn Edit / Start again của DEC-408 vẫn giữ; PM gỡ sau khi duyệt, Start again cần định nghĩa "chạy tiếp" trước). Config cũ chạy y hệt (test snapshot). **Đổi hành vi bot đang chạy:** lệnh bán của mọi bot Rebalancing đang chạy giờ không vượt số token đang giữ (trước đây có thể vượt khi bán gần hết một mã). Hết kế hoạch mua: `never` / `new_money` dừng `BUDGET_DONE` ("Buy plan finished"), threshold / schedule chạy tiếp. Câu "Order reduced" của lệnh mua theo kế hoạch thêm "Rest moves to the next buy.". Web chưa có form cho các field này (PR sau).

**Migration (chạy khi deploy):** không có.

**Biến môi trường mới:** không có.
