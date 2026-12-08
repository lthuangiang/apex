# Ondo Perps for team: bản phác đã duyệt

Chủ sản phẩm duyệt ngày 2026-12-08 (DEC-421). Dữ liệu trong ảnh là **dữ liệu mẫu**. Câu chữ là bản nháp; câu mới sẽ vào `_pendingReview` khi code.

- `ondo-team.html`: một file tự chứa, gồm bốn màn.
- Ảnh PNG `-1440.png`. Bản 390 px sẽ làm khi code, theo `docs/DESIGN.md`.

| # | Màn | Ảnh |
|---|---|---|
| 01 | Settings › Ondo Perps (chỉ role team): dán Key ID và Secret, chọn Mainnet / Sandbox, hướng dẫn tạo key `trade` có IP whitelist; trạng thái key bị từ chối và cảnh báo thiếu IP whitelist | `01-settings-add-key-1440.png` |
| 02 | Settings › Ondo Perps khi đã lưu key: `••4f2a`, quyền (Withdraw or transfer: never), phí đọc từ tài khoản, không có builder fee, danh sách bot Ondo, Remove key | `02-settings-connected-1440.png` |
| 03 | Tạo bot Market Making / Volume Builder: ô chọn Exchange (chỉ team), danh sách market Ondo, market đã có bot team bị khoá, ghi chú tạm dừng báo giá quanh giờ mở cửa | `03-new-bot-exchange-1440.png` |
| 04 | Nhãn sàn trong danh sách bot và trên trang Trading Agent; trạng thái "Quotes paused" quanh giờ mở cửa; Rewards hiện "Not available" | `04-badge-and-paused-1440.png` |

## Quy tắc đi kèm (DEC-421)

- Chỉ role `team` thấy, sau công tắc `ONDO_ENABLED`. Người dùng thường không có thay đổi gì.
- Chỉ nhận key có quyền `trade`; key có `transfer` bị từ chối và xoá. Secret chỉ nằm ở Vault và signer.
- Không có builder fee trên Ondo ở giai đoạn này.
- Thưởng của Ondo không đọc được qua API nên không hiện số (quy tắc 8).
- Giờ tạm dừng báo giá cần nguồn lịch thị trường. Nếu chưa có nguồn tin cậy thì chỉ hiện "Quotes paused" mà không ghi giờ.
