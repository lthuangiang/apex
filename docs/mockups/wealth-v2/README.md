# Wealth v2: bản phác đã duyệt

Chủ sản phẩm duyệt ngày 2026-11-29 (DEC-406, issue #612). Dữ liệu trong ảnh là **dữ liệu mẫu**; câu chữ là bản nháp, câu mới vào `_pendingReview` để PM duyệt khi code.

- `wealth-v2.html`: một file tự chứa, mười một màn.
- Ảnh PNG `-1440.png` (bản 390 px làm khi code).

| #   | Màn                                                                   | Ảnh                                    |
| --- | --------------------------------------------------------------------- | -------------------------------------- |
| 01  | Strategy Lab › Stock Index: giới thiệu, template, khối "New on SoDEX" | `01-stock-index-home-1440.png`         |
| 02  | Tạo index, bước 1: chọn mã (chỉ mã có trên spot) và tỉ trọng          | `02-pick-stocks-1440.png`              |
| 03  | Bước 2 và 3: cách mua, cách giữ tỉ trọng, chi phí và giới hạn         | `03-buy-and-balance-1440.png`          |
| 04  | Trading Agent: index đang chạy, hộp "Sell and stop"                   | `04-running-index-1440.png`            |
| 05  | Đầu tư quỹ SoDEX Wealth, ví ký từng bước                              | `05-invest-wealth-fund-1440.png`       |
| 06  | Radar tài sản mới và mẫu tin Telegram                                 | `06-new-on-sodex-1440.png`             |
| 07  | Chuyển tiền sang ví Wealth (Perps → Spot → ví ValueChain)             | `07-move-funds-1440.png`               |
| 08  | Người mới: nạp tiền vào SoDEX (**hoãn**)                              | `08-new-user-add-funds-1440.png`       |
| 09  | Người mới: bước cuối (**hoãn**)                                       | `09-new-user-start-1440.png`           |
| 10  | My Wealth cho người đã kết nối: thẻ ví Wealth, khi nào ví phải ký     | `10-connected-user-my-wealth-1440.png` |
| 11  | Sơ đồ luồng đầy đủ cho người đã có tài khoản                          | `11-wealth-flow-existing-user-1440.png` |

## Lưu ý khi code

- **Bản đầu của Stock Index (#613) chạy trên Rebalancing S6:** chỉ hiện những gì engine làm được. Mua chia kỳ theo lịch, "Wait for a dip", bán dần và cột giá vốn từng mã trong ảnh thuộc bản đầy đủ (#615).
- Số chữ ký ghi trong màn 10 và 11 tính theo tài liệu SoDEX, chưa chạy thử.
- Độ sâu sổ lệnh, giá, số dư trong ảnh là minh hoạ.
- Màn 05 ghi "DeskLabs shows no yield or return figures": câu này bỏ khi làm #614 (số liệu từ `wealth/markets`).
- Chuyển từ ví Wealth về lại Spot: bản phác dẫn sang SoDEX; đưa vào DeskLabs nếu tài liệu SoDEX cho phép và đích vẫn là tài khoản của chính người dùng (#616).
