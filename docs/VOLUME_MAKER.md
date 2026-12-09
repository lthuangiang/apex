# DRIFT — Volume Maker

> Một phần của bộ tài liệu DRIFT. Đọc `CLAUDE.md` ở gốc repo trước. Số mục giữ nguyên như bản gốc để các tham chiếu "mục X" vẫn đúng (xem bảng mục lục trong `CLAUDE.md`).

## 17. Volume Maker (bot sự kiện) **[phát hành có điều kiện]**

### 17.1 Điều lệ SoDEX đã kiểm tra (tài liệu công khai, ngày 26/10/2026)
- Mùa hiện tại "Layer 1 Season": bắt đầu 01/09/2026 12:00 UTC, kéo dài 20 tuần. Điểm đến từ khối lượng giao dịch spot + futures và open interest, cùng với Wealth/SLP Vault, mời bạn, Squad. Pool 900.000 SoPoints/tuần. Snapshot thứ Ba 12:00 UTC, phân phối thứ Sáu 12:00 UTC.
- Trọng số theo "Dynamic Weighting Model", chỉnh hằng tuần và **không công bố công thức**.
- SoDEX ghi rõ "zero tolerance for wash trading or any form of manipulative farming" và "Real liquidity contribution is always prioritized over robotic repetition".
- Tài liệu **không cấm** bot hay giao dịch qua API, nhưng cũng không định nghĩa wash trading và không có ngưỡng phạt cụ thể.
- API lệnh có `timeInForce`: `GTC=1`, `IOC=3`, `GTX=4` (post-only); `FOK` chưa hỗ trợ. Có `reduceOnly` (perps), `clOrdID` (`^[0-9a-zA-Z_-]{1,36}$`, duy nhất theo account). **Không có field self-trade prevention**.
- Fill có `isMaker`, `fee`, `builderFee`. `makerFeeRate` có thể âm (rebate).
- Rate limit: mỗi API key 20 lệnh/giây và 600 lệnh/phút; giới hạn theo địa chỉ ví là 1 request trên mỗi 1 USDC đã giao dịch luỹ kế, cộng sẵn 10.000 request ban đầu; khi bị giới hạn thì chỉ được 1 request mỗi 10 giây. Tối đa 1.000 lệnh mở (spot + perps).
- Order book (DEC-157): engine đọc REST `getOrderbook` mỗi 3 s cho **mỗi market khác nhau** đang có bot Market Making (cache theo market, không theo bot). Mở cho mọi perp nên weight theo IP tăng theo số market đang dùng; xem giới hạn 1200 weight/phút/IP ở `docs/OPEN_QUESTIONS.md`. Từ DEC-389, giá tốt nhất để báo giá lấy từ sổ WS (`md.<market>.book`) cho mọi bot; bản REST chỉ góp độ dày sổ và làm nguồn giá khi WS im. Sổ cũ quá 1,5 s (theo giờ đọc thật) thì bot báo giá theo sổ không đặt lệnh mở, chỉ còn lệnh đóng reduce-only.

Nguồn: [SoPoints Layer 1 Season](https://sodex.com/documentation/sopoints/layer-1-season), [Season 1](https://sodex.com/documentation/sopoints/season-1), [API rate limits](https://sodex.com/documentation/for-developers/developers/trading/api-rate-limits), [REST schema](https://sodex.com/documentation/for-developers/api-reference/trading-api/rest-v1/schema).

### 17.2 Bot làm gì
- Đặt báo giá hai phía bằng lệnh **post-only (GTX)** trên bất kỳ perp nào đang TRADING trên SoDEX (DEC-157), đòn bẩy 1–40× (mặc định 5×, DEC-99), làm mới mỗi N giây, giữ tồn kho (inventory) gần 0.
- Mục tiêu: tạo thanh khoản thật và khối lượng thật trong thời gian sự kiện, với **chi phí có trần**.
- Tham số và thông báo lỗi lấy theo artboard **Create · Volume Maker** và Bot Spec mục 3d / 4.

### 17.3 Quy tắc bắt buộc (chỉ cho Market Making; không áp dụng cho Volume Farming, DEC-101)
1. **Chống self-trade do DRIFT tự làm**, vì SoDEX không có STP. Trước mỗi lần đặt hoặc thay lệnh, engine kiểm tra mọi lệnh đang mở của account trên market đó, tính trên **tất cả bot**:
   - Lệnh mua phải có giá < giá ask thấp nhất của chính account.
   - Lệnh bán phải có giá > giá bid cao nhất của chính account.
   - Vi phạm thì bỏ lệnh và ghi `SELF_TRADE_BLOCKED`.
   - Mỗi account chỉ có một writer (shard lease, mục 3.3), nên phép kiểm tra này không bị race.
2. **Chỉ là maker.** Không có lệnh taker, trừ lệnh đóng reduce-only khi dừng bot. Chi phí của lệnh đó vẫn tính vào ngân sách.
3. **Trần chi phí.** chi phí = phí đã trả + lỗ đã chốt + lỗ chưa chốt trên tồn kho. Đạt 80% thì cảnh báo, 100% thì dừng. Hiện chi phí trên mỗi 1 triệu USD khối lượng theo thời gian thực.
4. **Tồn kho (DEC-100, thay quy tắc 50% / 100% cũ).** `u` = giá trị vị thế / max open position (mặc định 2 × order size, người dùng sửa được).
   - **Flat** (vị thế dưới mức tối thiểu của SoDEX): bid và ask đối xứng ở mid·(1 ∓ d), mỗi bên một order size.
     Vị thế khác 0 mà lệnh ở phía đi qua 0 (long → bán, short → mua) bị SoDEX từ chối vì thiếu margin thì huỷ các lệnh đang sống và đóng phần lẻ ngay bằng **một** lệnh market IOC reduce-only đúng bằng vị thế (tag `vm:<n>:dust:close`, không cần thêm margin; DEC-292). Lệnh đó còn chờ kết quả thì không gửi lại và không báo giá phía nào (chặn như lệnh cắt, DEC-260). Khớp hết thì ghi Decisions "Closed a small leftover position of {size} {asset} at market (below the SoDEX minimum), so quoting can continue." và báo giá hai phía như thường. Bị từ chối (mọi mã) thì không báo giá phía đi qua 0 tới khi vị thế đổi hoặc người dùng Resume (DEC-291), không gửi lại lệnh đóng trong cùng đợt; lý do từ chối đã có dòng "Order refused by SoDEX" của engine. Mỗi đợt (cùng vị thế) chỉ một lệnh đóng; vị thế đổi hoặc Resume thì là đợt mới.
   - **Có vị thế** (ngay từ fill đầu, không chờ 50%): phía đóng là lệnh post-only **reduce-only** ở mid·(1 ± d·(1−u)), cách mid ít nhất 1 tick; phía tăng vị thế lùi ra mid·(1 ∓ d·(2+2u)), khối lượng ≤ phần còn trống tới max open position. Vẫn báo giá hai phía để kiếm spread, không thành bot chỉ đóng lệnh.
   - **Đạt max open position** (u ≥ 1): chỉ báo giá phía đóng.
   - Khối lượng lệnh đóng = vị thế − phần chưa khớp của các lệnh đóng khác còn sống hoặc đang huỷ, làm tròn xuống theo lot; dưới mức tối thiểu thì không đặt.
   - SoDEX từ chối reduce-only (không phải vì post-only / risk) 2 lần liên tiếp thì lệnh đóng chuyển sang post-only thường, vẫn giới hạn theo khối lượng trên. Chưa kiểm chứng trên mainnet việc SoDEX nhận GTX kèm reduceOnly.
   - Fill thì báo giá lại sau tối thiểu 2 s (quy tắc 5).
   - **Đối soát:** fill của mọi lệnh bot đã gửi đều được tính, kể cả lệnh đã huỷ / thay (giới hạn theo khối lượng còn lại của lệnh). Engine đọc lịch sử khớp của SoDEX mỗi 10 s cho mỗi account + market, và đọc vị thế thật mỗi 30 s khi đây là bot duy nhất của account trên market đó; lệch quá 30 s thì lấy vị thế SoDEX, ghi "Position re-synced from SoDEX" và gắn cờ cần chú ý. **DEC-380 (#497):** chỉ lấy vị thế SoDEX khi đủ cả ba điều kiện: (a) số SoDEX vừa đọc (≤ 5 s trước lúc áp); (b) cùng một độ lệch (số SoDEX và sổ cái không đổi) qua các lần đọc kéo dài ≥ 30 s, lần đọc làm mốc cách fill gần nhất ≥ 60 s (account state SoDEX có thể cũ tới ~50 s), không có fill nào xen giữa (fill xoá độ lệch đang đếm); (c) lịch sử khớp đã đọc xong sau fill gần nhất và không còn lệnh đang huỷ chưa xác nhận. Không đủ thì chờ, không ghi đè. Ngoại lệ: SoDEX từ chối lệnh đóng reduce-only vì không có vị thế ("position not found") thì engine đọc lại vị thế ngay, và lần đọc sau đó mà SoDEX phẳng (vẫn cần (a), (c), không fill trong 5 s trước lúc đọc) được áp ngay: phẳng thì sổ cái về 0, còn vị thế thì lấy đúng chiều và số đã đọc rồi đóng reduce-only. Mọi fill xoá mốc nghi này. Bốn lần "position not found" liên tiếp chưa giải quyết được thì giữ mọi lệnh mới, ghi "Position needs a check" và gắn Needs attention (một lần); gỡ khi sổ cái và SoDEX cùng phẳng hoặc người dùng Resume. Lỗi "position not found" không bao giờ làm chuyển sang lệnh đóng không reduce-only (thay phần "lệnh đóng reduce-only bị từ chối 2 lần thì gửi không reduce-only" của DEC-100 cho riêng lỗi này; các mã từ chối khác giữ như cũ). Chốt độc lập với sổ cái: vị thế SoDEX đọc trong 45 s gần nhất đã chạm Max open position thì không đặt lệnh làm tăng vị thế đó (kể cả lệnh "đóng" theo sổ cái nếu không reduce-only). Lệnh huỷ chưa được xác nhận sau 60 s thì coi là xong.
5. **Rate limit.** Chu kỳ làm mới ≥ 2 s; thay lệnh theo batch; tôn trọng mọi giới hạn ở 17.1. Hết hạn mức thì chạy chậm lại, không được dồn lệnh.
6. **Cấm theo thiết kế:**
   - giao dịch giữa các account của cùng một người;
   - phối hợp báo giá giữa nhiều người dùng;
   - ngẫu nhiên hoá thời gian hay khối lượng để tránh bị phát hiện;
   - bất kỳ thiết lập nào chỉ tạo khối lượng mà không có thanh khoản thật nằm trên sổ lệnh.
7. **Câu chữ.** Không bao giờ hứa hẹn hay ước tính SoPoints. Luôn hiện: "SoDEX doesn't publish how volume converts to SoPoints and penalises wash trading, so points are not guaranteed." Checkbox xác nhận dùng câu riêng cho Volume Maker (theo artboard).

### 17.4 Builder fee riêng **[confirm]**
Đề xuất thu **0.01%** (`fee: 10` trong field `builder` của lệnh) cho bot này thay vì 0.05%, để DRIFT không hưởng lợi từ khối lượng người dùng bỏ tiền ra mua. Phí tính trên từng lệnh, nên làm được mà không cần người dùng approve lại.

### 17.5 Điều kiện phát hành
- Xin **xác nhận bằng văn bản** từ SoDEX rằng: bot market-making post-only, có chống self-trade và chạy qua API key của DRIFT, được phép tham gia Layer 1 Season (và các sự kiện sau), và không bị risk engine đánh dấu chỉ vì hoạt động đều đặn.
- Chưa có xác nhận: ẩn Volume Maker sau feature flag `VOLUME_MAKER_ENABLED=false`. Catalog không hiển thị, route trả 404.
- Có xác nhận: ghi ngày và nội dung xác nhận vào đây, rồi mới bật flag.
- **Trạng thái (2026-10-28):** đã code theo mục này (DEC-43), `VOLUME_MAKER_ENABLED=false` trong compose và `.env`. **Chưa có xác nhận của SoDEX.** Bật cờ ở api, engine và web cùng lúc.
- **Thay đổi (2026-10-30, DEC-80):** bỏ cờ `VOLUME_MAKER_ENABLED`. Volume Maker (và Volume Farm mới) chỉ hiện và chạy cho tài khoản được team bật ở Users › Volume bots. Quyết định bật cho ai là của team; vẫn nên xin xác nhận của SoDEX trước khi bật rộng.

### 17.6 Theo dõi trên Trading Agent
- Khối lượng đã tạo / mục tiêu; chi phí đã dùng / ngân sách.
- Chi phí trên mỗi 1 triệu USD khối lượng; tỷ lệ maker (phải là 100%).
- Tồn kho hiện tại; số lần `SELF_TRADE_BLOCKED`; hạn mức request còn lại.
- **Where the price PnL comes from** (DEC-227, artboard `MM-Markout`): fill thật của chính bot 24 giờ, markout
  5 / 30 / 60 s so với giá giữa (`mid_1s`), một bước giá (tick ÷ giá giữa), số vòng mua bán đóng lỗ "N of M" (vòng = vị
  thế 0 → 0, đảo chiều tách làm hai, lỗ theo Price PnL chưa trừ phí). Câu "In short" chỉ hiện khi một bước giá nhỏ hơn
  trung vị |Δ giá giữa 30 s| trên các fill; câu "Losers lose more steps than winners win." chỉ hiện khi lỗ trung bình mỗi
  đơn vị của vòng lỗ lớn hơn lãi trung bình của vòng lãi. API `GET /api/v1/bots/:id/mm-markout`.
- **Ways to lower it** (**đã ẩn**, DEC-241: gợi ý chưa đúng; logic `?suggest=` vẫn còn): mở `/bots/:id/edit?suggest=<option>`, chỉ điền sẵn form (không lưu nháp, không tự áp).
  `quote-back` = `quoteLevel` + 1 (tối đa 20); `pause-fast` bật cài đặt tương ứng (closeAtEntry là BETA, không có trong "Ways to lower it" cho tới khi replay v2 chứng minh giảm lỗ); "Move to a cheaper
  market" mở bước chọn market.
- **Close only at your entry price or better** (`closeAtEntry`, mặc định tắt, BETA; **ẩn khỏi form** từ DEC-241, config cũ vẫn chạy): lệnh đóng vẫn post-only reduce-only, giá =
  max(giá tốt nhất phía đóng, giá vào) khi long, min(…) khi short; giá vào (`avgCost`) chưa gồm phí, làm tròn tick về phía
  có lợi. Vị thế mở (tính từ lúc rời trạng thái phẳng) quá 30 phút → đóng theo cách thường, Decisions ghi một lần
  "Closing at the best price". Trần chi phí và `inventoryLossStop` vẫn áp dụng như cũ.
- **Pause on fast moves** (`pauseOnFastMoves`, mặc định tắt; **ẩn khỏi form** từ DEC-241, config cũ vẫn chạy): giá (cao nhất − thấp nhất) trong 6 s gần nhất ≥ max(3 bước giá, 2 bp của giá) → huỷ
  ngay lệnh mở, chỉ giữ lệnh đóng reduce-only; mỗi lần kích hoạt gia hạn thêm 15 s; hết hạn thì báo giá lại. Decisions ghi
  "Quotes paused on a fast move" / "Quoting again after a fast move". Độc lập với Smart quoting.
- **Smart quoting từ DEC-242:** tắt mặc định khi tạo bot mới (DEC-378, #498, thay phần "bật
  mặc định" của DEC-242; bot đang có giữ thiết lập của nó, config cũ thiếu trường vẫn tắt); người dùng tự bật. Gồm: định giá theo Binance, rút lệnh giá đã chạy qua, giữ lệnh nằm yên, sổ lệnh SoDEX thời gian thực
  (DEC-248), cắt vị thế khi giá chạy ngược (DEC-249), cộng hai bước còn lại của DEC-152 (khởi động, sổ lệnh lệch). Đà ngắn
  và xu hướng đã bỏ (DEC-247). Câu "How it works" trên form theo đúng các bước này.
- **Sổ lệnh SoDEX thời gian thực** (DEC-248): `marketdata` gửi `md.<market>.book` (giá mua / bán tốt nhất từ WS
  `bookTicker`, chỉ market có bot MM hoặc Volume Farm; market có bot mới được thêm vào kết nối WS ngay ở vòng 30 s). Bot MM
  chỉ nhận tin khi giá đổi; tin `refresh` (giá không đổi, gửi lại tối đa mỗi giây cho Volume Farm, DEC-298)
  không tới bot MM. Engine đóng dấu giờ nhận lúc NATS giao tin và mỗi market chỉ xử lý tin mới nhất (tin cũ đang chờ bị
  bỏ), các market chạy song song. Bot
  bật Smart quoting: lệnh **mở** đang sống bị giá tốt nhất bỏ lại phía sau (bid tốt nhất cao hơn bid của mình, ask tốt nhất
  thấp hơn ask của mình) thì đặt lại riêng phía đó ngay, cách lần báo giá trước ≥ 1,5 s (`VM_BOOK_STREAM`). Giá chạy về
  phía lệnh thì giữ nguyên; lệnh đóng và phía vừa khớp để chu kỳ thường. Giá WS còn mới (≤ 1,5 s) thì sổ lệnh REST 3 s chỉ
  cập nhật độ dày 10 mức, không đè giá. Decisions mỗi phút: "Order requests" (số request đặt + huỷ gửi SoDEX) để theo dõi
  hạn mức theo ví (17.1).
- **Cắt vị thế** (DEC-249): đang giữ vị thế mà giá Binance quy đổi chạy ngược giá vào ≥ 15 bp (`VM_CUT`) thì huỷ mọi lệnh
  và đóng cả vị thế bằng lệnh market IOC reduce-only (tag `vm:<cycle>:cut:close`); không cắt lại trong 5 s. Decisions
  "Position cut". Chỉ khi bật Smart quoting.
- **Giữ phía tăng vị thế khi đang cắt** (DEC-260): lệnh cắt chưa có kết quả thì không đặt lệnh mở ở phía làm
  tăng vị thế (long → mua, short → bán), kể cả khi SoDEX xác nhận huỷ lệnh mở phía đó hay tới nhịp đồng hồ. Gỡ khi lệnh
  cắt xong (khớp hết, bị từ chối, `orderDone`) hoặc 60 s (`VM_STALE_CANCEL_MS`) sau lúc cắt (đối soát vị thế bù phần lỡ).
  Lệnh cắt chưa có kết quả thì không cắt lại. Phía đóng và lệnh đóng không đổi.
- **Lệnh đóng:** SoDEX xác nhận huỷ một lệnh đóng mà bot còn vị thế thì báo giá lại sớm (≥ `VM_MIN_REQUOTE_MS`), không
  chờ hết chu kỳ (DEC-248).
- **Lệnh mở chờ xác nhận huỷ** (DEC-253): còn lệnh mở đã gửi huỷ ở bước trước mà SoDEX chưa xác nhận thì phía đó không
  đặt lệnh mở mới (lệnh mở đang nằm vẫn bị huỷ như thường), tới khi có `orderDone` hoặc hết 60 s; lệnh đóng và phía kia
  không bị ảnh hưởng.
  Đặt lại theo sổ lệnh không bao giờ huỷ lệnh đóng.
- **Huỷ rồi mới đặt** (DEC-257): mỗi lần báo giá lại, phía nào có lệnh mở đang nằm bị huỷ thì chờ SoDEX
  xác nhận huỷ (`orderDone`) rồi mới đặt lệnh mở mới cho phía đó; xác nhận tới là đặt ngay (chỉ phía đó, không chờ nhịp
  đồng hồ). Huỷ và đặt cùng lúc thì lệnh cũ có thể khớp khi lệnh huỷ đang đi và lệnh mới cũng khớp: vị thế vượt "Holds up
  to". Đặt lại ngay khi xác nhận tối đa một lần mỗi 2 s cho mỗi phía (`VM_MIN_REQUOTE_MS`); sớm hơn thì để nhịp đồng hồ.
  Lần đặt lại này không tính là một lần báo giá (không đổi `lastRefresh`). Lệnh đóng, và lệnh mở Smart quoting giữ nằm yên
  (cùng giá), không đổi.
- **Giữ lệnh đóng cùng giá** (DEC-390): ở lần báo giá đầy đủ, lệnh đóng rc reduce-only đang nằm có đúng giá đích mới, đặt chưa quá 10 s
  (`VM_RC_KEEP_MAX_MS`, để lệnh đã chết mà tin WS trễ vẫn được huỷ và đối soát) và tổng phần chưa khớp không vượt khối lượng cần đóng thì được giữ nguyên (không huỷ, không đặt lại); vị thế tăng thì chỉ
  đặt thêm phần còn thiếu. Giá đổi, phần chưa khớp vượt vị thế, lệnh đóng không reduce-only, hoặc bot đang giữ lệnh
  (#497) thì huỷ rồi mới đặt như cũ. Sổ cũ (DEC-389) thì không so giá: lệnh đóng đang được giữ vẫn nằm. Áp cho cả bot
  bật và tắt Smart quoting.
- **Dọn lệnh cũ không chặn báo giá** (DEC-251): nhịp đồng hồ dọn lệnh đã xong quá `VM_KEEP_DONE_MS` rồi báo giá luôn trong
  cùng nhịp.
- **Định giá theo Binance** (một phần của **Smart quoting**; DEC-242, thay "Binance guard" của DEC-241):
  `marketdata` nghe `bookTicker` của Binance USDT-M futures cho mọi market có bot MM mà Binance có (`BTC-USD` →
  `BTCUSDT`; danh sách đọc lại mỗi 30 s), quy đổi giá giữa Binance về SoDEX bằng chênh lệch nền (trung vị 60 s, cần ≥ 30
  mẫu) và gửi `md.<market>.fair` khi giá đổi ≥ 0,25 bp (không dày hơn 250 ms, nhắc lại mỗi 2 s); lần cập nhật Binance cuối
  đã nhận quá 1 s thì không gửi và không lấy mẫu nền (DEC-243). Bot chỉ dùng giá có giờ Binance trong vòng 1,5 s
  (không phải theo lúc engine nhận). Bot bật Smart quoting:
  (1) lệnh **mở thêm vị thế** không bao giờ vượt giá này ± 0,5 bp (`VM_ORACLE.marginBp`): ask ≥ giá × 1,00005 (làm tròn
  lên tick), bid ≤ giá × 0,99995 (làm tròn xuống); lệnh đóng vẫn đứng ở giá tốt nhất; giá cũ hơn 3 s thì không dùng.
  (2) Lệnh mở đang sống mà giá Binance đã chạy qua (ask thấp hơn, bid cao hơn) thì rút ngay và báo giá lại sớm.
  (3) **Giữ lệnh nằm yên**: khi làm mới báo giá, lệnh mở có đúng giá và khối lượng mới (chưa khớp gì) thì không huỷ,
  không đặt lại (giữ chỗ trong hàng chờ). Decisions: "Ask pulled" / "Bid pulled" (giờ Binance, giá Binance, giá lệnh),
  "Ask cancelled" / "Bid cancelled" (giờ SoDEX xác nhận, số ms tính từ lúc Binance chạy), mỗi phút "Binance pricing"
  khi có rút hoặc đặt lùi ra. Không có biến môi trường: Binance không đọc được thì bot chạy như không có giá này. Lý do:
  Binance đi trước giá SoDEX BTC khoảng 0,25 s; account 23342 (MM lớn) gom báo giá của maker nhỏ ngay sau khi Binance
  chạy; huỷ sau tín hiệu (DEC-241) luôn tới sàn muộn (bot prod 2026-11-15: 17 lần huỷ, 383–638 ms, CPM $284); backtest
  43 phút BTC: định giá theo Binance lề 0,5 bp giảm CPM khoảng 20% (ít fill hơn khoảng 37%). Giao dịch công khai giữ `bi`
  / `si` (account mua / bán) trong file thô.

### 17.7 Gợi ý market theo chi phí / $1M (DEC-228, thay phần xếp hạng của DEC-227)
- **UI:** không còn bước "Choose a market" riêng. `/bots/new/volume_maker` mở thẳng form; dưới field Contract có khối
  "Suggested for market making": tối đa 3 market (đủ dữ liệu, không "Too little volume", rẻ nhất trước), bấm thì điền
  Contract; dòng "Estimated cost here: …" cho contract đang chọn; "Compare all markets" mở bảng đầy đủ (sheet trên mobile,
  dialog trên desktop). Chi phí hiện dạng **khoảng**: đầu dưới = chỉ phí (phí maker SoDEX + builder fee MM của người xem,
  `feesPerMillion`, khi giá không chạy ngược), đầu trên = ước tính có cả lỗ giá thường gặp (`totalCostPerMillion`): dòng
  gợi ý "{market} · {low}–{high} per $1M · up to {capacity}/day", đầu trên ≤ đầu dưới thì một số (số thấp hơn), chi phí ≤ 0
  ghi "0 or less". Bảng có hai cột "Fees only / $1M" và "With usual price moves / $1M" (xếp theo cột thứ hai), không có cột
  nguồn số (Your bots / Model; logic trộn vẫn giữ ở backend), dòng giải thích dưới bảng nói đầu trên không phải mức tối
  đa. Bảng mặc định ẩn market "Too little volume" và chưa đủ dữ liệu, nút "Show all markets ({n} hidden)" ↔ "Hide markets
  with too little volume", lựa chọn giữ trong phiên. Chưa market nào đủ dữ liệu: "Suggestions appear once we have a day of
  SoDEX data.".
- **"Where to quote" khác 0 (DEC-396, docs/mockups/mm-est-cpm):** mô hình chỉ đúng cho `quoteLevel` 0, nên ô "Where to
  quote" của form khác 0 thì không hiện số nào của mô hình (không mượn số của mức 0, không bao giờ hiện 0). Chỉ đúng số 0
  mới là mức 0; ô rỗng / sai cũng hiện bản chỉ phí. Đổi ô là khối đổi ngay (đọc giá trị form, không gọi lại API, backend
  không cần biết `quoteLevel`). (1) Gợi ý: cùng điều kiện (đủ dữ liệu, không "Too little volume"), tối đa 3, xếp theo sức
  chứa; dòng "{market} · up to {capacity}/day" + câu "Most volume first. Cost with the usual price moves is only estimated
  when Where to quote is 0.". (2) Dòng contract đang chọn: "Fees here: {fees} per $1M. Price moves are not estimated when
  Where to quote is above 0, so the real cost can be higher." (`feesPerMillion`); market không có trong danh sách vẫn
  "Estimated cost here: not enough data yet.". (3) Bảng: bỏ cột "Price PnL / $1M" và "With usual price moves / $1M", bỏ
  nút "Cheapest first" và nhãn "Cheapest", xếp theo sức chứa; mô tả "Fees and volume for every market, from the last 24
  hours on SoDEX. Most volume first. Cost with the usual price moves is only estimated when Where to quote is 0." và dòng
  dưới bảng "Fees only = the SoDEX maker fee plus the DeskLabs builder fee. Price moves at this Where to quote are not
  estimated, so the real cost can be higher.". Mức 0 giữ nguyên như trên. Chỉ màn Create có khối này (Edit khoá Contract).
- **API** `GET /api/v1/markets/mm-cost` (phần thị trường cache 5 phút; phần của người xem tính mỗi lần): mỗi market có
  `stepBps`, `swingBps`, `volume24h`, `capacityPerDay`, `tooLittleVolume`, `candleMinutes24h`, `activeMinutes24h`,
  `hoursWithData`, `trades24h`, `notional24h`, `publicPricePnlPerMillion` (đối chiếu), `pricePnlPerMillion`, `source`,
  `yourRoundTrips`, `totalCostPerMillion`; kèm `modelVersion`, `model {a, k}`, `suggested`. Danh sách đã xếp.
- **Mô hình:** PnL giá (bps trên volume) = a × bước − k × dao động 1 phút, chặn ≤ 0. Bước = tick ÷ giá đóng nến 1m mới
  nhất; dao động = độ lệch chuẩn mẫu % thay đổi giữa các nến 1m 24 giờ, chỉ tính khi ≥ 720 nến và ≥ 720 phút có volume (một phút có volume = volume quote ≥ $50; market thưa gần như phút nào cũng có giao dịch vài cent, nên đếm volume > 0 không chặn được)
  (thiếu → không đủ dữ liệu). Hệ số mới nhất trong `mm_model_coefs`, chưa có thì a = 0,25, k = 0,095 (version 0).
- **Bot của người xem:** fill 24 giờ của bot MM live **quoteLevel 0** (version đang chạy, cùng quy tắc với fit hằng ngày;
  DEC-396) của chính người xem ở market đó → PnL giá gồm phần chưa chốt (vị thế
  ròng trong cửa sổ định giá ở giá đóng nến mới nhất), trộn (n × thực + 50 × mô hình) / (n + 50), n = số vòng đóng; nguồn
  `source` = "yours" (không hiện trên bảng). Bot của người khác không bao giờ hiện trong số của người xem.
- **Chi phí / $1M** = phí maker SoDEX của market (`makerFee` × 1.000.000, thiếu thì 0,012%) + builder fee MM của người
  dùng (rate × 10) − PnL giá × 100.
- **Sức chứa** "up to … / day" = 5% volume 24h; dưới $100K / ngày là "Too little volume", không gợi ý, xếp sau.
- **Xếp hạng:** đủ dữ liệu + đủ sức chứa (chi phí tăng dần; mọi chi phí ≤ 0 coi như bằng nhau và xếp theo sức chứa), rồi
  "Too little volume", rồi thiếu dữ liệu. "Most volume" trong bảng xếp theo sức chứa.
- **Fit hằng ngày** (scheduler, mỗi 10 phút kiểm tra, một lần cho ngày UTC hôm qua): mỗi (bot, market, ngày) live,
  quoteLevel 0, ≥ 50 vòng đóng, market đủ 720 phút có volume là một điểm (bước, dao động, PnL giá, trọng số = volume). Bot
  của team luôn dùng; bot của user khác chỉ dùng khi có ≥ 3 tài khoản như vậy. Dưới 5 điểm: giữ a = 0,25, fit k; đủ 5
  điểm: fit cả hai, a trong [0; 0,5], k ≥ 0. Không có điểm → không ghi dòng mới.
- **Nguồn dữ liệu thị trường:** như DEC-227 (WS `bookTicker` + `trade` trên kết nối Perps sẵn có, top 30 + market có bot
  MM; markout công khai gom theo giờ vào `mm_market_hourly`, giữ 48 giờ), cộng lưu thô theo giờ cho v2 (DEPLOY mục 4).

### 17.8 Market Making trên Ondo Perps (team, DEC-421, DEC-423)

- Chỉ role team, sau `ONDO_ENABLED`; mỗi market Ondo chỉ một bot team đang chạy / pause (`ONDO_MARKET_TAKEN`). Không builder fee.
- Quy tắc market (tick, bước size, min size) từ `md:instr:ondo:<SYM>`; phí maker / taker = phí Base của từng market Ondo trả (`makerFee` / `takerFee` của `GET /v1/markets`, lúc chốt là 0,02% / 0,05%) trừ 5% referral (DEC-421 mục 6), tức 0,019% / 0,0475%; thiếu thì dùng 0,019% / 0,0475% (DEC-431). Market dạng `NVDA-USD.P`.
- Hai phía post-only như trên SoDEX. Lệnh đóng gửi post-only không kèm reduce-only vì Ondo không nhận hai cờ cùng lúc (`reduce_only_invalid_tif`, DEC-428); khối lượng vẫn chặn theo vị thế. Giá mới lệch lệnh đang nằm sổ ≤ 10 bp của giá giữa thì sửa giá (`amend`); lệch hơn, hoặc `amend` không thành, thì huỷ rồi đặt lại. Cùng giá thì giữ lệnh.
- **DEC-425 (thay phần rút báo giá của DEC-423):** bot Ondo báo giá 24/7, kể cả khi nguồn giá ngoài (`md:feed`) `closed` / không rõ và quanh lúc mở lại. Rủi ro gap do trần chi phí của bot chặn (`costBudget` = phí + lỗ đã chốt + lỗ chưa chốt; chạm 100% thì dừng `BUDGET_DONE`). Lúc gap, lỗ có thể vượt trần trước khi bot kịp dừng. Logic `feedGate` vẫn còn trong chiến lược nhưng engine không bật.
- **Stop trên Ondo (DEC-432):** sau khi huỷ lệnh của bot và cancel-all theo market, engine đọc lệnh đang mở của market; còn lệnh mang tiền tố clOrdID của bot thì huỷ và giữ `stopping`, đọc lại sau ≥ 5 s, chỉ kết thúc khi sổ sạch. Stop kèm "Close position" đóng theo vị thế thật đọc từ Ondo (`GET /v1/perps/positions`), không theo sổ cái; đọc lỗi thì giữ `stopping` và đọc lại, không đóng mù. Huỷ gặp `order_already_fully_filled` / `order_already_canceled` thì đọc lệnh và fill ngay, fill vào sổ cái. Vị thế thật của bot Ondo được đưa cho chiến lược mỗi 30 s (`positionSync`) như trên SoDEX.
