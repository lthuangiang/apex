# vTBD (sau v2.24.3)

Danh sách tính từ tag `v2.24.3` (2026-11-30). Tag `v2.24.2` đã bị xoá ngày 2026-12-01 vì gắn nhầm vào commit cũ `e11ddeae` (22/11).

## Cho người dùng (English, dùng được cho GitHub Release)

- Portfolio › My Wealth now shows your stock indexes: total value, what you put in and the result after fees, a card per index with its weights and next buy or check, and every stock you hold through your indexes with its average cost. It shows even if you hold nothing on SoDEX Wealth.

Not financial advice. Past results are not a forecast.

## Kỹ thuật

- **My Wealth hiện khối Stock Index thật (#632, DEC-414):** bỏ flag build-time `NEXT_PUBLIC_STOCK_INDEX_PORTFOLIO_ENABLED` (v2.24.3 luôn ẩn khối này vì image không nhận biến). Bố cục theo bản phác wealth-v2 màn 12. API: avg cost / result từng mã lấy từ sổ giá vốn `state.cost` (#615); "Put in" = investment − `reserve`; lần mua kế tiếp lấy từ `nextBuyAt` (trước đây đọc nhầm `lastRebalanceAt`); Share tính trên giá trị cổ phiếu. Schema `indexNextActionSchema` (buy) thêm `amount`, `buyNumber`, `buyCount`, `frequency`; `stockHoldingSchema` thêm `costHeld`.
- **Review PM #634:** chỉ bot live (bỏ paper); bot đã dừng ra danh sách "Stopped indexes" riêng, không vào tổng / look-through (response thêm `stopped[]`, `indexEntrySchema` thêm `selling`); nhãn trạng thái dùng `states.*` + "Selling…"; tiền không còn "−$0.00", số cổ phần quỹ / cổ phiếu tối đa 6 chữ số thập phân (lỗi đang có trên prod ở bảng Wealth); đọc giá lỗi thì ghi log; bảng look-through không còn bị cắt cột Share.

**Migration:** không có. **Biến môi trường:** bỏ `NEXT_PUBLIC_STOCK_INDEX_PORTFOLIO_ENABLED` (không cần đặt gì).
