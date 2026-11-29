# vTBD (sau v2.24.0)

PM đổi tên file theo tag khi người dùng gõ "release" (xem `docs/RELEASE.md` mục 2; số version để TBD). Danh sách tính từ tag `v2.24.0` (2026-11-29). Mục nào ghi **chưa merge** là việc đang làm: khi PR merge thì bỏ chữ đó và thêm số PR; PR không vào bản này thì xoá dòng.

## Cho người dùng (English, dùng được cho GitHub Release)

Chưa có thay đổi.

Not financial advice. Past results are not a forecast.

## Kỹ thuật

Chưa có thay đổi.

- **Dữ liệu thị trường SoDEX Wealth (#614, PR #623, chưa merge; Refs #612):** đọc `GET /api/v1/wealth/markets` (có trong tài liệu SoDEX: Wealth API › Markets › Market board; allowlist GET, weight 20). Cache 5 phút, single-flight, dùng chung cho `/markets/us` (dòng quỹ và token quỹ, trường mới `quote`, optional) và `/wealth/me` (holdings, `quote`); hết ngân sách giữ bản cũ ≤ 30 phút (gộp vào `wealthReadAt` / `wealthStale`). APY chỉ khi SoDEX ghi `yieldStatus = "ready"` (quỹ lợi suất); `apy7d` của quỹ thường bị bỏ; `dayVolume` không đọc. Web US Market + My Wealth: cột 1M / 1Y return, Dividend yield, APY (khi có), Market session, Source (nguồn + thời điểm); bỏ câu "DeskLabs shows no yield or return figures". Câu mới ở `_pendingReview`. Thêm khoảng **4 weight / phút** (công thức `docs/DEPLOY.md` mục 2.24).

- **Stock Index bản đầy đủ, phần chiến lược (#615 PR1, PR #626, chưa merge; Refs #612, DEC-410):** Rebalancing S6 thêm field tuỳ chọn `buyPlan` (mua theo lịch, dồn vào mã thiếu tỷ trọng), `rebalanceWhen` `new_money` / `never`, `dipWait` (1,5% / 72 giờ), giá vốn từng mã; S6 có `applyVersion` nên Edit không mua lại khoản đầu tư (gỡ chặn Edit của DEC-408 sau khi merge). Config cũ chạy y hệt (test snapshot). Lệnh bán S6 kẹp về số đang giữ. Câu "Order reduced" của lệnh mua theo kế hoạch thêm "Rest moves to the next buy.". Web chưa có form cho các field này (PR sau).

**Migration (chạy khi deploy):** không có.

**Biến môi trường mới:** không có.
