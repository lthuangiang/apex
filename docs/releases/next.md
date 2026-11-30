# vTBD (sau v2.24.1)

PM đổi tên file theo tag khi người dùng gõ "release" (xem `docs/RELEASE.md` mục 2; số version để TBD). Danh sách tính từ tag `v2.24.1` (2026-11-29). Mục nào ghi **chưa merge** là việc đang làm: khi PR merge thì bỏ chữ đó và thêm số PR; PR không vào bản này thì xoá dòng.

## Cho người dùng (English, dùng được cho GitHub Release)

- Rebalancing and Stock Index bots: "Start again" on a stopped bot continues the last run — your holdings, cash and cost basis carry over (like Resume). The bot never buys again on start. If the bot stopped due to "Sell and stop", ran out of its scheduled buys, or holdings can't be confirmed yet, Start again is refused with a clear message.
- Rebalancing and Stock Index bots: Edit is now available in all states (DEC-408 lifted).
- Stock Index bots: "Sell and stop" in the Stop dialog sells your stocks in parts (once a minute, at most 25% of the buy side of each order book) and then stops the bot. It can take up to 24 hours; amounts below SoDEX's minimum order size stay as stock. Plain "Stop" still keeps your stocks.
- New on SoDEX: US Market lists new spot stocks, perps and Wealth funds from the last 30 days, with when DeskLabs first saw them trading and their order book. DeskLabs can tell you once per new asset in the bell and on Telegram; turn it off in Settings › Notifications.

- Portfolio › My Wealth — Stock Index summary (#632): when you have Stock Index bots (Rebalancing strategy with stocks), My Wealth shows a tile, per-index cards with proportion bars and Value / Put in / Result, and an "All stocks you hold through indexes" table. Guarded by `NEXT_PUBLIC_STOCK_INDEX_PORTFOLIO_ENABLED` (default off).

Not financial advice. Past results are not a forecast.

## Kỹ thuật

- **Start again = chạy tiếp như Resume cho bot S6 (#615 PR3, chưa merge; DEC-412, DEC-408 gỡ):** `checkRebalancingRun` (cổng API thuần) phân loại bốn trường hợp (`continue` / `fresh` / `sold` / `unknown`). `newRunVersion` sao chép runtime row với versionId mới cho `continue` để engine dùng state cũ trực tiếp (không gọi `initialState`); `fresh` vẫn khởi tạo lại. API từ chối 409 cho `sold`, `unknown`, `BUDGET_DONE`. Engine `#load` thêm nhánh phòng thủ: gọi `module.continueRun(config, saved.state)` khi versionId lệch và module có hook + bot ở `starting`, đặt `resumeOwed = true` để gửi `resumed` kèm giá mới nhất ở sự kiện đầu tiên. `rebalancingEditBlocked` / `rebalancingStartAgainBlocked` luôn trả `false` (deprecated); `assertEditAllowed` / `assertStartAgainAllowed` xoá khỏi service. Web: Edit Rebalancing hoạt động bình thường, lỗi 409 từ API hiện câu chữ theo reason code mới. Không có migration.
- **Stock Index bản đầy đủ, phần chiến lược (#615 PR1, PR #626, chưa merge; Refs #612, DEC-410):** Rebalancing S6 thêm field tuỳ chọn `buyPlan` (mua theo lịch, dồn vào mã thiếu tỷ trọng), `rebalanceWhen` `new_money` / `never`, `dipWait` (1,5% / 72 giờ), giá vốn từng mã; S6 có `applyVersion` nên Edit không mua lại khoản đầu tư. Config cũ chạy y hệt (test snapshot). **Đổi hành vi bot đang chạy:** lệnh bán của mọi bot Rebalancing đang chạy giờ không vượt số token đang giữ. Hết kế hoạch mua: `never` / `new_money` dừng `BUDGET_DONE` ("Buy plan finished"), threshold / schedule chạy tiếp. Câu "Order reduced" của lệnh mua theo kế hoạch thêm "Rest moves to the next buy.". Web chưa có form cho các field này (PR sau).

- **Stock Index "Sell and stop" (#615 PR2, PR #629, chưa merge; Refs #612, DEC-409):** api nhận `closePosition: true` khi Stop bot Stock Index (bot Spot khác bỏ qua như trước), `BotSummary.selling`; engine gửi `sellStop`, giữ `stopping` tới khi chiến lược bán xong (tối đa 24 giờ, quá hạn thì `stopped` + Needs attention + số chưa bán từng mã), miễn DEC-255 chỉ cho lệnh Spot bán tag `close:sell:` của bot đó; chiến lược bán dần mỗi 60 s ≤ 25% notional 10 mức phía mua; web hộp Stop hai lựa chọn và "Selling…". Không thêm reason code. Câu mới ở `_pendingReview`.
- **Radar tài sản mới (#618, PR #627, chưa merge; Refs #612, DEC-411):** scheduler (mỗi `NEW_LISTINGS_INTERVAL_MIN` phút, mặc định 15) so symbol spot / perps công khai và `GET /wealth/funds` với bảng `new_listings`; lượt đầu mỗi loại chỉ đặt mốc; "Listed" = lần đầu thấy `TRADING` (HALT chỉ ghi lúc thấy). Tài sản mới → một `jobs.notify` `new_listing` / user (nhóm mới `newListings`: in-app bật, Telegram bật, email tắt; tắt được ở Settings), kèm sổ 10 mức nếu đọc được; quá 10 tài sản / lượt thì chỉ ghi bảng. `GET /api/v1/markets/new` + bảng "New on SoDEX" trong US Market (nút "Add to an index" / "Invest" / "Start a bot", empty state). Telegram có hai nút (nút hành động + "Open US Market"). Câu mới ở `_pendingReview` (web, jobs).

- `GET /api/v1/portfolio/stock-indexes` (#632, DEC-413): endpoint trả danh sách Stock Index bot của user, giá trị hiện tại theo giá spot Redis, gộp stocks. Schema mới `StockIndexPortfolioResponse` ở `@drift/shared`.
- `StockIndexPortfolioView` thêm vào `MyWealthView`, bảo vệ bởi `NEXT_PUBLIC_STOCK_INDEX_PORTFOLIO_ENABLED`.
- Câu chữ mới `en.json` → `myWealth.stockIndex.*` (`_pendingReview`).

**Migration (chạy khi deploy):** `0068_new_listings` (#618, chỉ thêm bảng); không có migration mới cho #632.

**Biến môi trường mới:** `NEW_LISTINGS_ENABLED` (api + scheduler, mặc định `false`: chỉ team nhận tin), `NEW_LISTINGS_INTERVAL_MIN` (scheduler, mặc định `15`); xem `docs/DEPLOY.md` mục 2.27. `NEXT_PUBLIC_STOCK_INDEX_PORTFOLIO_ENABLED` (web, mặc định `false`: hiện khối Stock Index trên My Wealth khi bật).
