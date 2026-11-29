# vTBD (sau v2.24.0)

PM đổi tên file theo tag khi người dùng gõ "release" (xem `docs/RELEASE.md` mục 2; số version để TBD). Danh sách tính từ tag `v2.24.0` (2026-11-29). Mục nào ghi **chưa merge** là việc đang làm: khi PR merge thì bỏ chữ đó và thêm số PR; PR không vào bản này thì xoá dòng.

## Cho người dùng (English, dùng được cho GitHub Release)

- Rebalancing and Stock Index bots can't be edited or started again after they start for now. Pause and Resume work as before. To change settings or invest more, create a new bot.
- New on SoDEX: US Market lists new spot stocks, perps and Wealth funds from the last 30 days, with when DeskLabs first saw them trading and their order book. DeskLabs can tell you once per new asset in the bell and on Telegram; turn it off in Settings › Notifications.

Not financial advice. Past results are not a forecast.

## Kỹ thuật

- **Chặn tạm Edit và Start again cho bot Rebalancing / Stock Index đã chạy (DEC-408, PR chưa merge; Refs #615, #612):** S6 chưa có `applyVersion`, Edit dựng lại state bằng `initialState` nên bot mua lại cả khoản đầu tư. API từ chối tạo version mới cho bot `rebalancing` không phải draft (Edit, Review this run, AI Desk Apply / Switch back, MCP `draft_bot_change`): 409 `FEATURE_NOT_READY`, `details.reason = "rebalancing_edit_unavailable"`. Web ẩn Edit ở Strategy Lab, khoá nút ở Trading Agent kèm lý do, `/bots/:id/edit` hiện câu thay form. Start again bot đã dừng cũng chặn (`newRunVersion` dựng state mới): 409 `FEATURE_NOT_READY`, `details.reason = "rebalancing_start_again_unavailable"`; Trading Agent khoá nút kèm câu. Pause / Resume giữ nguyên. Không đổi engine. Câu mới ở `_pendingReview`.

- **Dữ liệu thị trường SoDEX Wealth (#614, PR #623, chưa merge; Refs #612):** đọc `GET /api/v1/wealth/markets` (có trong tài liệu SoDEX: Wealth API › Markets › Market board; allowlist GET, weight 20). Cache 5 phút, single-flight, dùng chung cho `/markets/us` (dòng quỹ và token quỹ, trường mới `quote`, optional) và `/wealth/me` (holdings, `quote`); hết ngân sách giữ bản cũ ≤ 30 phút (gộp vào `wealthReadAt` / `wealthStale`). APY chỉ khi SoDEX ghi `yieldStatus = "ready"` (quỹ lợi suất); `apy7d` của quỹ thường bị bỏ; `dayVolume` không đọc. Web US Market + My Wealth: cột 1M / 1Y return, Dividend yield, APY (khi có), Market session, Source (nguồn + thời điểm); bỏ câu "DeskLabs shows no yield or return figures". Câu mới ở `_pendingReview`. Thêm khoảng **4 weight / phút** (công thức `docs/DEPLOY.md` mục 2.24).

- **Radar tài sản mới (#618, PR #627, chưa merge; Refs #612, DEC-411):** scheduler (mỗi `NEW_LISTINGS_INTERVAL_MIN` phút, mặc định 15) so symbol spot / perps công khai và `GET /wealth/funds` với bảng `new_listings`; lượt đầu mỗi loại chỉ đặt mốc; "Listed" = lần đầu thấy `TRADING` (HALT chỉ ghi lúc thấy). Tài sản mới → một `jobs.notify` `new_listing` / user (nhóm mới `newListings`: in-app bật, Telegram bật, email tắt; tắt được ở Settings), kèm sổ 10 mức nếu đọc được; quá 10 tài sản / lượt thì chỉ ghi bảng. `GET /api/v1/markets/new` + bảng "New on SoDEX" trong US Market (nút "Add to an index" / "Invest" / "Start a bot", empty state). Telegram có hai nút (nút hành động + "Open US Market"). Câu mới ở `_pendingReview` (web, jobs).

**Migration (chạy khi deploy):** `0068_new_listings` (#618, chỉ thêm bảng).

**Biến môi trường mới:** `NEW_LISTINGS_ENABLED` (api + scheduler, mặc định `false`: chỉ team nhận tin), `NEW_LISTINGS_INTERVAL_MIN` (scheduler, mặc định `15`); xem `docs/DEPLOY.md` mục 2.27.
