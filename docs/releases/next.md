# vTBD (sau v2.23.0)

PM đổi tên file theo tag khi người dùng gõ "release" (xem `docs/RELEASE.md` mục 2; số version để TBD). Danh sách tính từ tag `v2.23.0` (2026-11-28). Mục nào ghi **chưa merge** là việc đang làm: khi PR merge thì bỏ chữ đó và thêm số PR; PR không vào bản này thì xoá dòng.

## Cho người dùng (English, dùng được cho GitHub Release)

Chưa có thay đổi.

Not financial advice. Past results are not a forecast.

## Kỹ thuật

- **Stock Index bản đầu, phần api (#613, PR #622, chưa merge; DEC-407):** route mới `GET /api/v1/markets/stocks` (sau `US_MARKET_ENABLED`): cổ phiếu token đang có trên spot SoDEX (bỏ crypto, token quỹ, perps) kèm giá, trạng thái sổ, sổ 10 mức, nhãn Thin / Very thin, vị thế tối đa, `addable`, luật lệnh; cache 30 s. `DEFAULT_DEPTH_CAP_MARKETS` thêm các cặp cổ phiếu token spot (`vNVDA_vUSDC`, `vAAPL_vUSDC`…): bot trên các mã này bị giới hạn theo sổ lệnh như ANT / token quỹ. Không đổi engine; bot Stock Index là bot Rebalancing (S6). VPS đặt `DEPTH_CAP_MARKETS` riêng thì phải thêm tay (hoặc đặt `default`).

- **Hotfix ngân sách đọc SoDEX Wealth (#608, PR #610, chưa merge):** sau v2.23.0, `GET /api/v1/wealth/me` trả 429 `sodex_wealth_budget` ngay khi mở trang. Danh sách quỹ cache 5 phút, `trading-status` 3 phút (tách khỏi chu kỳ 30 s của sổ lệnh Anthropic); `/wealth/me` dùng chung danh sách quỹ; lời gọi đồng thời cùng khoá chỉ gửi một lần. Hết ngân sách: `/markets/us` giữ bản Wealth cũ (≤ 30 phút) kèm `wealthReadAt` / `wealthStale` (trường mới, optional), web hiện "Fund data read … ago" (câu mới, ở `_pendingReview`); `/wealth/me` giữ bản cũ ≤ 30 phút. Một người mở US Market + My Wealth: khoảng 253 → 84 weight / phút. Log `wealth: weight used last minute` mỗi phút (api + scheduler). Công thức trần ở `docs/DEPLOY.md` mục 2.24.
- **Stock Index bản đầu, web (#613, PR #621, chưa merge):** Strategy Lab › Stock Index (`/stock-index`, sau công tắc `usMarket`): template chỉ gồm mã đang giao dịch trên spot, chọn mã + tỉ trọng (Auto theo độ sâu sổ spot trần 30% / sàn 3%, Equal, My own; Undo), mua một lần và cân bằng theo ngưỡng / lịch, Review rồi tạo bot Rebalancing thật (`maxTradePct` 100, `initialBuy` all_now) và sang Trading Agent. Hộp Stop của bot Stock Index ghi rõ Stop giữ cổ phiếu. Câu mới ở `_pendingReview`.

- **Dữ liệu thị trường SoDEX Wealth (#614, PR #623, chưa merge; Refs #612):** đọc `GET /api/v1/wealth/markets` (có trong tài liệu SoDEX: Wealth API › Markets › Market board; allowlist GET, weight 20). Cache 5 phút, single-flight, dùng chung cho `/markets/us` (dòng quỹ và token quỹ, trường mới `quote`, optional) và `/wealth/me` (holdings, `quote`); hết ngân sách giữ bản cũ ≤ 30 phút (gộp vào `wealthReadAt` / `wealthStale`). APY chỉ khi SoDEX ghi `yieldStatus = "ready"` (quỹ lợi suất); `apy7d` của quỹ thường bị bỏ; `dayVolume` không đọc. Web US Market + My Wealth: cột 1M / 1Y return, Dividend yield, APY (khi có), Market session, Source (nguồn + thời điểm); bỏ câu "DeskLabs shows no yield or return figures". Câu mới ở `_pendingReview`. Thêm khoảng **4 weight / phút** (công thức `docs/DEPLOY.md` mục 2.24).

**Migration (chạy khi deploy):** không có.

**Biến môi trường mới:** không có. **Đổi mặc định:** `WEALTH_READ_MAX_WEIGHT_PER_MIN` 400 → **600** (api + scheduler, cùng giá trị; #608). VPS đã đặt giá trị riêng trong `.env` thì giá trị đó vẫn thắng; muốn đỡ ngay trước khi lên bản này có thể đặt `WEALTH_READ_MAX_WEIGHT_PER_MIN=600` rồi `docker compose up -d api scheduler`.
