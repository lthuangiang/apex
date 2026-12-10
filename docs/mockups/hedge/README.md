# Hedge (team only): bản phác đã duyệt

Product owner duyệt ngày 2026-12-10 (DEC-433). Dữ liệu trong ảnh là **dữ liệu mẫu**. Câu chữ là bản nháp; câu mới vào `_pendingReview` khi code.

- `hedge.html`: một file tự chứa, gồm 6 màn. `hedge-1440.png`: ảnh 1440 px. Bản 390 px làm khi code theo `docs/DESIGN.md`.

| # | Màn |
|---|---|
| A | Strategy Lab: thẻ Hedge, nhãn Team |
| B | Tạo bot, chế độ Two exchanges: market chung, 2 leg tự chọn chiều theo giá, Size and slices, Exits, One round (phí theo maker / taker), Before it starts |
| C | Tạo bot, chế độ One exchange: chọn sàn, cặp gợi ý (tương quan 30 ngày + funding), tự chọn cặp, Sides each round |
| D | Trading Agent, Two exchanges: số liệu, tiến độ phần, 2 leg, nhật ký |
| F | Trading Agent, One exchange: leg đang mở có funding, bảng các vòng kèm lý do chọn chiều |
| E | Trạng thái dừng: sàn không phản hồi, ký quỹ thấp, giá 2 sàn lệch quá xa, 2 leg lệch khối lượng |
