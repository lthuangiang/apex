# My Wealth v3: bản phác đã duyệt

Người dùng duyệt ngày 2026-12-03 (DEC-417, issue #639). Dữ liệu trong ảnh là **dữ liệu mẫu**; câu chữ tiếng Anh chép nguyên văn khi code, câu mới vào `_pendingReview` để PM duyệt.

- `my-wealth-v3.html`: một file tự chứa, hai màn (A, B).
- Ảnh PNG 1440 px (bản 390 px làm khi code).

| Màn | Nội dung                                                                                        | Ảnh                     | Task |
| --- | ----------------------------------------------------------------------------------------------- | ----------------------- | ---- |
| A   | Portfolio › My Wealth: ô tổng, "Your stock indexes" lên đầu, bảng thành phần, quỹ, Alerts, Activity | `v3-a-my-wealth.png`    | #641 |
| B   | Trang chi tiết index: tóm tắt, bảng Stocks, Weights, Rules                                       | `v3-b-index-detail.png` | #642 |

## Lưu ý khi code

- **Ô vàng** (nền vàng, viền đứt) là ghi chú của PM, không phải UI.
- **Không làm khung "Value over time"** ở màn B: chưa có lịch sử giá trị index theo ngày (người dùng chốt, DEC-417).
- Index đã dừng: bảng từng mã theo sổ bot lúc dừng + cột "In your Spot now" đọc số dư Spot thật (lỗi đọc → "Not available"); vẫn không cộng vào tổng hay look-through (DEC-414, DEC-417).
- Activity: 6 dòng mới nhất, lọc All / Indexes / Funds, "Show more"; không cắt cột ở 1440 và 390.
- Ô "Being processed" chỉ hiện khi có yêu cầu đang chờ.
- Thanh tỉ trọng và ô màu từng mã trong ảnh là minh hoạ; khi code dùng token của `packages/ui`, không chép mã hex.
