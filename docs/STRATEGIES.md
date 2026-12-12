# DRIFT — Spec từng chiến lược

> Nguồn: artboard "Bot & settings spec" mục 4 và các artboard Create · <Strategy>. File này là bản dùng để code; canvas chỉ để đối chiếu giao diện.

## Quy ước chung cho mọi chiến lược
- **Label, help text, error message** trong bảng là câu chữ UI (tiếng Anh), chép nguyên văn vào `messages/en.json`.
- **Default** là giá trị tham khảo. Khi dùng AI parameters, giá trị thật lấy từ `docs/RECO_ENGINE.md` mục 10.5. Khi người dùng bấm `Clear parameters`, field để trống và giá trị AI chỉ hiện làm placeholder `e.g. …`.
- Cột **Step** cho biết field thuộc nhóm nào trong panel tham số: `2` = Market (& leverage), `3` = Parameters, `4` = Risk & exits.
- Khoảng giá trị phụ thuộc SoDEX (min size, tick, lot, max leverage) **đọc từ market info**, không hard-code.
- Mỗi chiến lược có một zod schema trong `packages/strategies/<key>/schema.ts`, dùng chung cho web, API, engine, backtest.
- Mỗi chiến lược có một hàm thuần `step(config, state, event) → { actions, state }` trong `packages/strategies/<key>/index.ts`. `event` gồm: `tick` (giá mới), `fill`, `orderAck`, `orderReject`, `timer`, `fundingPaid`. `actions` gồm: `place`, `cancel`, `replace`, `pause(reason)`, `stop(reason)`.
- Mọi lệnh có `clOrdID` tất định (`docs/ARCHITECTURE.md` mục 3.3) và field `builder` theo `docs/SODEX.md` mục 5.3.
- Đòn bẩy của bot perp luôn ≤ min(cap của account, `maxLeverage` của market).
- **Giới hạn theo sổ lệnh (DEC-402 mục 5 và bổ sung 2026-11-28, #590), áp cho mọi chiến lược tiền thật, chỉ ở market trong `DEPTH_CAP_MARKETS` (mặc định `ANT-USD`, `vANT_vUSDC`, 8 cặp token quỹ và mọi cặp cổ phiếu token spot `v<TICKER>_vUSDC` của `STOCK_TOKENS` (DEC-407, #613); trống = tắt; `*` = mọi market, chưa dùng) và chỉ khi sổ của market đó đang `Thin` / `Very thin` / rỗng.** Market ngoài danh sách: không đọc sổ, không cắt, không kiểm lúc tạo / sửa. Web lấy danh sách từ `GET /api/v1/features` (`depthCapMarkets`). Độ sâu = tổng notional 10 mức giá mỗi phía; `Thin` khi một phía dưới 10.000 USD, `Very thin` khi dưới 1.000 USD, `Empty` khi một phía không có lệnh. Market đủ sâu (cả hai phía ≥ 10.000 USD) giữ hành vi cũ, kể cả khi nằm trong danh sách. Bot paper (`mode = paper`) không áp. Logic thuần ở `packages/strategies/src/common/depth-cap.ts`.
  - **Lúc tạo bot** (api, `assertDepthFits`): tổng vị thế tối đa ≤ notional phía mỏng hơn; sổ rỗng một phía thì không tạo. Đọc sổ lỗi thì không tạo (`SODEX_UNAVAILABLE`), không đoán độ sâu. Sổ cache 30 s theo market. Tổng vị thế tối đa (`maxPositionsOf`): Spot Grid = investment; Futures Grid = margin × leverage; Spot DCA = base + mọi safety; Futures DCA = (base + mọi safety) × leverage; Recurring Buy = một lần mua (các lần mua cách nhau theo ngày / tuần); Rebalancing = investment × tỷ trọng của từng market; Funding Arb = investment / 2 mỗi chân; TWAP = totalSize × giá giữa của sổ; Market Making = max open position (hoặc order size × max orders); AI Adaptive DCA = maxExposure; Copy Trade = maxExposure trên từng market; Volume Farm = order size tối đa. `news_signal` không có market cố định lúc tạo nên chỉ có trần 25% ở engine.
  - **Lúc sửa bot:** chỉ kiểm khi bản sửa làm tăng tổng vị thế tối đa ở market nào đó (so với version mới nhất). Sửa không tăng vốn không bao giờ bị chặn; bot đang chạy không bao giờ bị dừng vì quy tắc này.
  - Câu lỗi (`VALIDATION_FAILED`, `details.reason = "order_book_depth"`, PM duyệt 2026-11-28): "Too large for {market}'s order book: max position is {limit} USD here (the thinner side of the top 10 levels)." / "{market} has no orders on one side of the order book. Try again when it trades."
  - **Lệnh khớp ngay để VÀO / TĂNG vị thế** (market hoặc IOC, không reduce-only, không phải lệnh bán Spot, không ngược chiều vị thế đang có): engine cắt về 25% notional 10 mức của phía nó ăn (mua ăn ask, bán ăn bid; làm tròn xuống theo lot) và ghi Decisions "Order reduced" kèm số cũ → mới. Phía đó rỗng → "Waiting: order book empty"; trần 25% nhỏ hơn min size → "Waiting: order book too thin"; mỗi đợt chờ ghi một dòng. Lúc chờ engine giữ cả bước (state không đổi, như lệch vị thế DEC-306) để sự kiện thị trường kế tiếp chiến lược quyết lại; bước có cả lệnh đóng, hoặc sự kiện fill / ack, thì chỉ bỏ lệnh vào và báo chiến lược `orderDone` như một lệnh IOC không khớp gì. Hai chân có hedge trong cùng bước (Funding Arb) không bao giờ bị gửi lệch nhau: một chân bị cắt hay phải chờ thì cả hai chờ. Engine đọc sổ lỗi thì dùng lần đọc được gần nhất trong 60 s, không có thì lệnh vào chờ (không ghi Decisions vì không biết nguyên nhân).
  - **Không bao giờ bị cắt hay chờ:** lệnh đóng, reduce-only, stop loss, take profit, lệnh đóng của Stop, và mọi lệnh limit nằm chờ (grid, safety DCA, maker). Lệnh đóng gửi nguyên khối lượng; phần SoDEX chưa khớp đi luồng thử lại sẵn có (không có bước "đóng thành nhiều phần").

---

## S1. Spot Grid (`spot_grid`) · Spot · builder fee: chỉ lệnh bán

**Cách chạy:**
1. Tính các mức giá từ lower → upper theo spacing (arithmetic: cách đều theo giá; geometric: cách đều theo %), làm tròn theo tick.
2. Lúc start: đặt lệnh mua limit ở mọi mức dưới giá hiện tại, lệnh bán limit ở mọi mức trên giá hiện tại (phần tài sản cơ sở để bán được mua bằng một lệnh market lúc start **[confirm cách khởi tạo]**).
   - First entry = Now (mặc định) chỉ vào khi giá đang nằm trong khoảng lower–upper; giá đang ngoài khoảng thì bot chờ giá vào khoảng (Trading Agent hiện "Waiting for price · {lower}–{upper}"), không mua market cả vốn. Màn Create cảnh báo "Price is outside your range. The bot waits until the price enters it." nhưng không chặn Start (DEC-235).
3. Khi một lệnh mua ở mức *i* khớp → đặt lệnh bán ở mức *i+1*. Khi lệnh bán ở mức *i* khớp → đặt lệnh mua ở mức *i−1*.
   - **Khớp một phần (DEC-359, #261):** mỗi lần khớp ghi vào sổ cái ngay, đúng khối lượng và giá của lần khớp đó. Lệnh của mức vẫn được theo dõi, kèm phần đã khớp, tới khi khớp hết hoặc SoDEX báo lệnh kết thúc. Chỉ khi lệnh **khớp hết** mới đặt **một** lệnh đối ứng, khối lượng bằng tổng đã khớp; khớp đủ trong một lần thì như trên. Không bao giờ đặt lệnh đối ứng lớn hơn phần đã khớp.
   - Lệnh khớp một phần rồi kết thúc (`orderDone`, hoặc bị huỷ vì vượt giới hạn khối lượng theo vị thế): đặt lệnh đối ứng cho phần đã khớp nếu đạt min size của SoDEX; dưới min size thì không đặt, phần vị thế đó để Resume hoặc lệnh đóng xử lý. Khi bot dừng (stop / pause) thì không đặt lệnh mới; fill tới sau vẫn vào sổ cái, Resume dựng lại lệnh theo vị thế thật.
   - Giới hạn khối lượng lệnh đang mở theo vị thế (DEC-320) tính lệnh đã khớp một phần theo phần còn lại (khối lượng đặt − đã khớp).
   - **Fill tới sau khi lệnh đã kết thúc (DEC-362, #426):** lịch sử lệnh của SoDEX trễ hơn trade, nên trade của một lệnh có thể tới sau `orderDone` hoặc sau xác nhận huỷ. Fill đó vẫn vào sổ cái, đúng khối lượng và giá, không bao giờ quá khối lượng đặt (fill phát lại không ghi trùng). Nếu lệnh kết thúc hoặc bị huỷ vì giới hạn khối lượng khi grid đang chạy, phần khớp muộn chưa có lệnh đối ứng được đặt thêm **một** lệnh đối ứng khi đạt min size của SoDEX (dưới min size thì cộng dồn với lần khớp muộn sau), nên tổng đối ứng bằng tổng đã khớp. Lệnh huỷ lúc bot dừng, lệnh của version cũ, hoặc khi bot đang dừng: chỉ vào sổ cái.
4. Giá ra ngoài range: không đặt lệnh mới, bot vẫn `running` với cờ `needs_attention`.
5. Giá chạm stop → `stop(STOP_LOSS)`. Tổng lợi nhuận chạm take profit → `stop(TAKE_PROFIT)`. Lỗ chạm max loss → `pause(BOT_MAX_LOSS)`.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Market | ADA/USDT | Any SoDEX spot market | Required. |
| 3 | Lower price | −9% from last | > 0, < upper, on tick | Must be lower than the upper price. |
| 3 | Upper price | +10% from last | > lower, on tick | Must be higher than the lower price. |
| 3 | Grid levels | 10 | 2–200; step must exceed round-trip fees | Step smaller than round-trip fees. |
| 3 | Spacing | Arithmetic | Arithmetic or Geometric | — |
| 3 | Investment | — | ≥ levels × min order size; ≤ free Spot balance | More than your available Spot balance. |
| 3 | Start when price crosses | empty | Optional; inside the range | Must be inside the grid range. |
| 4 | Stop if price falls below | lower − 6% | Optional; < lower | Must be below the lower price. |
| 4 | Take profit at total profit | empty | Optional; > 0% | Must be above 0. |
| 4 | Max loss for this bot | 10% of investment | > 0; < investment | Must be below the investment. |
| 4 | When the bot stops | Keep base asset | Keep base asset / Sell at market | — |

Preview: order size per level, step %, số lệnh lúc start, round-trip fees. Backtest: net result, fees, max drawdown, fills · time in range.

---

## S2. Futures Grid (`futures_grid`) · Perps · builder fee: cả hai chiều

**Cách chạy:** như Spot Grid, nhưng trên perp:
- **Neutral:** bắt đầu không có vị thế; mua dưới giá, bán trên giá.
- **Long:** mở sẵn vị thế long tương ứng các mức trên giá hiện tại, rồi chạy grid.
- **Short:** ngược lại với Long.
- Funding được ghi vào PnL của bot. Giá thanh lý lấy từ SoDEX preview, không tự tính.
- Khi dừng: huỷ mọi lệnh rồi `Close position at market` (reduce-only) hoặc `Keep position` theo cấu hình.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Contract | BTC-PERP | Any SoDEX perp | Required. |
| 2 | Leverage | 1× | 1× to min(account cap 3×, SoDEX market max) | Above your 3.0× account cap. |
| 2 | Margin mode | Cross | Cross or Isolated **[confirm SoDEX support]** | — |
| 3 | Direction | Neutral | Neutral / Long / Short | — |
| 3 | Lower price | −8% from mark | > 0, < upper, on tick | Must be lower than the upper price. |
| 3 | Upper price | +7% from mark | > lower, on tick | Must be higher than the lower price. |
| 3 | Grid levels | 20 | 2–200 | Step smaller than round-trip fees. |
| 3 | Spacing | Arithmetic | Arithmetic or Geometric | — |
| 3 | Margin | — | ≤ free Perps balance | More than your available Perps balance. |
| 3 | Start when price crosses | empty | Optional | Must be inside the grid range. |
| 4 | Stop if price falls below | lower − 3% | Below lower; isolated: lỗ khi chạm stop với mọi mức long đã khớp (mọi mức trừ mức trên cùng) ≤ 90% margin; cross: chỉ cảnh báo dưới ô (DEC-237) | Past liquidation at {L}× isolated. Use above {price}. |
| 4 | Stop if price rises above | — | **Bắt buộc với Short / Neutral**; above upper; isolated: lỗ khi chạm stop với mọi mức short đã khớp (mọi mức trừ mức dưới cùng) ≤ 90% margin; cross: chỉ cảnh báo | Required. / Past liquidation at {L}× isolated. Use below {price}. |
| 4 | Max loss for this bot | 10% of margin | < margin | Must be below the margin. |
| 4 | When the bot stops | Close position at market | Close at market / Keep position | — |

Preview: vị thế khi khớp hết, liquidation (từ SoDEX), step %, funding hiện tại. Backtest: net result, fees + funding, max drawdown, fills · time in range.

---

## S3. Spot DCA (`spot_dca`) · Spot · builder fee: chỉ lệnh bán

**Cách chạy (mỗi chu kỳ):**
1. Mua base order (market) khi start, hoặc khi giá ≤ mức người dùng chọn.
2. Đặt sẵn các safety order limit bên dưới. Mức thứ *k* cách giá base `d₁ × (1 + m + … + m^(k−1))`, với d₁ = mức giảm đầu, m = step multiplier. Khối lượng safety thứ *k* = `safety × v^(k−1)`, với v = size multiplier.
3. Đặt lệnh take profit = giá mua trung bình × (1 + TP%), cập nhật lại sau mỗi lần safety khớp.
4. Take profit khớp → kết thúc chu kỳ, huỷ các safety còn lại, bắt đầu chu kỳ mới (nếu chưa đạt max cycles).
5. Stop loss (nếu đặt) tính từ giá trung bình → bán hết, `stop(STOP_LOSS)`.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Market | ETH/USDT | Spot market | Required. |
| 3 | Base order | 50 | ≥ SoDEX min size | Below SoDEX minimum order size. |
| 3 | Safety order | 50 | ≥ SoDEX min size | Below SoDEX minimum order size. |
| 3 | Max safety orders | 5 | 0–20 | Allowed 0–20. |
| 3 | Price drop to first safety order | 2% | 0.1–20% | Allowed 0.1–20%. |
| 3 | Step multiplier | 1.2× | 1–3× | Allowed 1–3×. |
| 3 | Size multiplier | 1.5× | 1–3× | Allowed 1–3×. |
| 3 | Take profit | 1.5% | > round-trip fees | Must be above round-trip fees. |
| 3 | Start | Immediately | Immediately / When price ≤ level | — |
| 4 | Stop loss | empty | Optional; larger than last safety drop | Must be larger than the last safety order drop. |
| 4 | Max cycles | unlimited | Optional; ≥ 1 | Must be 1 or more. |
| 4 | Max loss for this bot | — | < max capital used | Must be below max capital used. |

Preview: vốn tối đa dùng, mức giảm được bao phủ, số lệnh lúc start, số safety order. Backtest: net result, completed cycles, max drawdown, max safety orders used.

---

## S4. Futures DCA (`futures_dca`) · Perps · builder fee: cả hai chiều

**Cách chạy:** như Spot DCA trên perp. Với Long thì safety đặt khi giá giảm; với Short thì khi giá tăng. Stop loss **bắt buộc**, tính từ giá vào trung bình, và phải nằm trước giá thanh lý (SoDEX preview). Khi dừng thì đóng vị thế bằng lệnh reduce-only.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Contract | BTC-PERP | Perp | Required. |
| 2 | Leverage | 1× | 1× to min(account cap 3×, SoDEX market max) | Above your 3.0× account cap. |
| 2 | Margin mode | Cross | Cross or Isolated **[confirm]** | — |
| 3 | Direction | Long | Long / Short | — |
| 3 | Base / safety order | 100 / 100 | Margin; ≥ min size at leverage | Below SoDEX minimum order size. |
| 3 | Max safety orders | 4 | 0–20 | Allowed 0–20. |
| 3 | Price move to first safety | 1.5% | 0.1–20% | Allowed 0.1–20%. |
| 3 | Step / size multiplier | 1.3× / 1.5× | 1–3× | Allowed 1–3×. |
| 3 | Take profit | 1.2% | > round-trip fees | Must be above round-trip fees. |
| 4 | Stop loss | 12% | Required; isolated: < 90% / đòn bẩy (tính từ giá vốn); cross: chỉ cảnh báo dưới ô "With cross margin, liquidation depends on your whole Perps balance. This stop may be past it." (DEC-237) | Past liquidation at {L}× isolated. Use below {pct}%. |
| 4 | Max loss for this bot | — | < max margin used | Must be below max margin used. |

Preview: margin tối đa dùng, liquidation khi đủ size (từ SoDEX), mức biến động được bao phủ, funding. Backtest: net result, completed cycles, max drawdown, stop loss hits.

---

## S5. Recurring Buy (`recurring_buy`) · Spot · builder fee: không (chỉ mua)

**Cách chạy:** engine gửi `timer` mỗi vòng; bot chỉ hành động khi tới lịch (múi giờ người dùng, DEC-61). Mỗi lần: kiểm tra giá (nếu có "Skip buys above price") và số dư, rồi đặt lệnh market mua đúng số tiền. Lần bị bỏ qua được ghi log, **không** mua bù sau. Hết ngân sách hoặc đủ số lần → `stop(BUDGET_DONE)`. Bot không bao giờ bán.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Market | BTC/USDT | Spot | Required. |
| 3 | Amount per buy | 150 | ≥ SoDEX min size | Below SoDEX minimum order size. |
| 3 | Frequency | Weekly | Daily / Weekly / Monthly | — |
| 3 | Day and time | Mon 09:00 | In user time zone | — |
| 3 | Ends | After budget | Never / After budget / After N buys | — |
| 3 | Total budget | 3,000 | ≥ one buy | Must be at least one buy. |
| 4 | Skip buys above price | empty | Optional; skipped buys are not made up | Must be above 0. |
| 4 | If balance is too low | Skip and notify | Skip and notify / Pause | — |

Preview: số lần × số tiền, lần mua tiếp theo, ngày kết thúc. Backtest: buys made, avg buy price, value vs cost, skipped buys.

---

## S6. Rebalancing (`rebalancing`) · Spot · builder fee: chỉ lệnh bán

**Cách chạy:**
1. Lúc start: mua từng tài sản tới tỷ trọng mục tiêu bằng số vốn đã cấp, theo "Initial buy" (DEC-222):
   - **All now** (mặc định; config thiếu field cũng là All now): mua một lần như rebalance thường.
   - **Over N hours** (N = 2–72): N phần, mỗi giờ một phần, tính từ lúc có đủ giá. Phần k chỉ mua, đưa mỗi tài sản tới k/N giá trị mục tiêu (luỹ kế), vẫn chịu "Max trade per rebalance". Phần nào dưới min size của SoDEX thì phần đó không có lệnh; vì mục tiêu là luỹ kế nên phần sau tự bù. Trong lúc mua dần không rebalance theo ngưỡng / lịch; xong phần N thì chạy rebalance thường. Field khoá sau khi tạo bot. Trading Agent hiện "Initial buy: {done} of {total} parts".
2. Cứ 5 phút **[confirm]** tính tỷ trọng hiện tại theo giá quote asset.
3. Kiểm tra điều kiện rebalance: với chế độ threshold, có tài sản lệch quá ngưỡng; với chế độ schedule, tới giờ hẹn.
4. Khi rebalance: bán tài sản thừa, mua tài sản thiếu bằng lệnh limit IOC đặt ở **ask × (1 + 0,3%)** khi mua và **bid × (1 − 0,3%)** khi bán (biên trượt giá cố định, không có trên form). Engine gửi đỉnh sổ lệnh Spot của mọi market trong giỏ mỗi 60 s; sổ lệnh cũ hơn 3 phút hoặc thiếu market nào thì chờ, không đặt theo giá khớp gần nhất. **Tổng** các lệnh của một lần rebalance (kể cả lần mua đầu All now) không quá "Max trade per rebalance" × giá trị danh mục; lần mua đầu bị giới hạn thì log "Bought {pct}% of the target allocation; the rest follows in the next rebalances." (DEC-236)
5. Giá trị danh mục dưới ngưỡng → `stop(STOP_LOSS)`. Đạt take profit → `stop(TAKE_PROFIT)`. Khi dừng, tài sản được giữ nguyên.
6. **Stop của người dùng (đối chiếu code 2026-11-29, #613):** engine huỷ lệnh còn mở của bot (lệnh IOC nên thường không còn), chờ đối soát lệnh `unknown`, rồi dừng. **Không bán gì:** state S6 không có sổ cái `ledger` nên nhánh đóng vị thế của engine không gửi lệnh, kể cả khi `closeOnStop = true`. Token đã mua và USDC còn lại nằm nguyên trong số dư Spot của người dùng. **Ngoại lệ "Sell and stop" (DEC-409):** bot Stock Index mà người dùng chọn "Sell and stop" thì chiến lược bán dần (xem mục "Sell and stop" bên dưới); nhánh đóng chung vẫn không gửi gì.

7. **Edit và Start again (DEC-412, #615 PR3):** DEC-408 đã gỡ. Edit bot Rebalancing / Stock Index hoạt động bình thường (S6 đã có `applyVersion` từ DEC-410). **Start again** bot đã dừng bình thường (còn giữ cổ phiếu) chạy tiếp như Resume: holdings / cash / fees / giá vốn / tiến độ kế hoạch giữ nguyên; engine gửi `resumed` kèm giá mới nhất. API kiểm tra `checkRebalancingRun` và từ chối 409 theo bốn trường hợp: `continue` (được); `fresh` (chưa mua gì → khởi tạo lại như bot mới, được); `sold` (đã Sell and stop hoặc không còn giữ gì → 409 "Your stocks have been sold"); `unknown` (còn lệnh IOC đang chờ hoặc state không đọc được → 409 "orders may still be settling"). Bot dừng vì hết ngân sách mua (`BUDGET_DONE`) cũng bị từ chối 409 ("All scheduled buys are done"). **Pause / Resume không đổi** (DEC-240). **DEC-415 (#635):** Start again chỉ sau Stop thường (`reasonCode` null / `STOPPED_BY_USER`; STOP_LOSS, TAKE_PROFIT và mọi lý do khác → 409 `rebalancing_stopped_by_rule`); với `continue`, số dư Spot thật của từng mã đang giữ không được thấp hơn state quá một `stepSize` của market (thấp hơn → 409 `rebalancing_unknown`); kiểm lại dưới khoá dòng bot (runtime row đọc `for update`), rồi state đã gieo (`continueRebalancingRun`, có cờ `continued`) được ghi vào `bot_runtime` với version mới trong cùng transaction Start. Engine không bao giờ dựng lại `initialState` cho bot S6 có runtime row. **Khoá hẹp khi Edit bot đã chạy** (không áp cho draft; web, MCP `draft_bot_change`, AI Desk Apply, Review this run): 409 `STATE_CONFLICT` khi đổi `investment` của bot không có `buyPlan` (`rebalancing_investment_locked`), bật / tắt `buyPlan` (`rebalancing_buy_plan_locked`), xoá một mã khỏi rổ (`rebalancing_asset_removed`). Form Edit web khoá Investment và không cho xoá / đổi mã đang giữ (tỷ trọng và mã mới vẫn sửa được).

**Stock Index bản đầu (#613, DEC-406 mục 2, DEC-407):** chạy trên đúng S6 này, không đổi engine. Cấu hình: `quoteAsset = "USDC"` (nghĩa là `vUSDC` trên SoDEX, như mọi bot S6), mỗi cổ phiếu là `{ asset: "<TICKER>", market: "v<TICKER>_vUSDC" }` lấy từ `GET /api/v1/markets/stocks` (`ticker`, `symbol`). Lưu ý cỡ lệnh: mỗi lệnh của một mã phải ≥ `minNotional` (5 USD) **sau** khi nhân tỷ trọng và "Max trade per rebalance" rồi làm tròn theo `stepSize`; lệnh nhỏ hơn bị bỏ qua (không lỗi, không log riêng), nên bot rất nhỏ có thể chạy mà không mua được mã nào. Mã HALT không có giá từ luồng nến (marketdata chỉ theo symbol `TRADING` lúc khởi động) nên bot có mã đó sẽ chờ giá mãi: chỉ cho thêm mã `addable`.

**Stock Index bản đầy đủ (#615 PR1, DEC-410): logic thuần ở `packages/strategies/src/rebalancing/{index,plan,schema,constants}.ts`, chưa có UI / API (PR sau).** Vẫn là S6 (`strategy = "rebalancing"`); mọi field mới tuỳ chọn, config cũ (không `buyPlan`, `rebalanceWhen` threshold / schedule) chạy y hệt trước (test snapshot `rebalancing-legacy.test.ts` tạo trên code cũ).
- **Config mới:** `buyPlan?: { amountPerBuy, frequency: daily | weekly | monthly, dayOfWeek? (0–6), dayOfMonth? (1–28), time "HH:mm", timeZone, buyCount ≥ 1 }` (lịch dùng `nextRun` của Recurring Buy, múi giờ người dùng); `investment` phải bằng `amountPerBuy × buyCount` ("Must equal amount per buy × number of buys.") nên `maxPositionsOf` và kiểm số dư không đổi; không đi cùng Initial buy Over N hours ("Not available with a buy plan."). `rebalanceWhen` thêm `new_money` và `never`, chỉ hợp lệ khi có `buyPlan` ("Needs a buy plan."). `dipWait?: boolean` (mặc định tắt, chỉ với `buyPlan`).
- **State mới (tuỳ chọn):** `reserve` = ngân sách chưa tới kỳ, **không** tính vào `portfolioValue` / `currentWeights` (chỉ cộng vào khi so Stop if value below / Take profit); `buysDone`, `nextBuyAt`, `dip`, `buyRound`, `followBuys`, `emptyBooks`; `cost` / `realized` theo mã. Bot cũ không có `cost` thì để trống (UI hiện "Not available").
- **Lúc start:** có `buyPlan` thì không mua lần đầu; lần mua thứ nhất ở mốc lịch đầu tiên sau khi có đủ giá và sổ lệnh (như Recurring Buy).
- **Mỗi lần mua:** chuyển `amountPerBuy` từ `reserve` sang `cash`. Tiền dùng được = cash ÷ (1 + phí taker) để số dư không âm khi khớp ở giá đặt. `never`: chia theo tỷ trọng mục tiêu. Chế độ khác: `T' = Σvalue + cash`, `deficit_i = max(0, w_i·T' − value_i)`; Σdeficit ≤ tiền thì mua đúng deficit, phần dư chia theo tỷ trọng (phần của quote asset ở lại cash); không thì chia tiền theo tỷ lệ deficit; khác cách chia đều thì ghi "Rebalanced with new money". Lệnh limit IOC ở ask × 1,003 như rebalance, clOrdID `rebal:buy:<k>:<asset>`, tag `rebal:buy:<asset>`; không chịu Max trade per rebalance (đó là tiền mới, không phải đổi tỷ trọng) nhưng vẫn chịu giới hạn theo sổ lệnh (DEC-402 mục 5). Mã có sổ trả null (rỗng một phía hoặc đọc lỗi), 25% phía ask (10 mức) < `minNotional`, hoặc dưới mức tối thiểu sau khi làm tròn lot thì **chiến lược tự bỏ trước khi gửi** (cổng độ sâu của engine không phải giữ cả bước), tiền ở lại cash cho lần sau. Lệnh bị cổng cắt: phần chưa khớp ở lại cash, "Order reduced" thêm "Rest moves to the next buy.". Lần mua tính khi tới kỳ (kể cả khi mọi mã bị bỏ); lần lỡ khi pause hoặc engine dừng không mua bù (số lần giữ nguyên, kế hoạch dài thêm). Hết lệnh của lần mua: "Buy {k} of {n} done" (nếu có khớp). Hết kế hoạch (đủ số lần, không còn lệnh / mã chờ): `never` **và** `new_money` ghi "Buy plan finished" · "All {n} buys are done. The bot stops here; your stocks stay in your SoDEX Spot account." rồi `stop(BUDGET_DONE)` như Recurring Buy, không bán gì; `threshold` / `schedule` chạy tiếp để cân bằng (PM chốt 2026-11-29).
- **Wait for a dip** (cố định 1,5% / 72 giờ, không chỉnh): tới kỳ T thì chia tiền như trên rồi chờ từng mã; đáy = giá giữa thấp nhất của sổ (mỗi 60 s) từ T; mua mã i khi giá giữa ≥ đáy × 1,015 hoặc tới T + 72 h. Lần mua kế chỉ được tính khi mọi mã của lần này đã mua (hoặc bị bỏ). Trong lúc chờ không rebalance.
- **Bốn chế độ cân bằng:** `never` (không bao giờ bán; hết kế hoạch thì dừng); `new_money` (chỉ cân bằng bằng tiền của lần mua; hết kế hoạch thì dừng); `schedule` (tới lịch thì rebalance đầy đủ); `threshold`: lệch quá ngưỡng mà còn lần mua trong ≤ 7 ngày thì thử phân bổ lần mua đó trên giấy, nếu sau đó lệch ≤ ngưỡng thì chờ, không thì chỉ bán phần vượt `max(0, value_i − w_i·(T + nextBuy))` (vẫn chịu Max trade per rebalance, câu "Largest drift {x}%. Sold only what the next buy can't fix."); lần mua kế xa hơn 7 ngày hoặc kế hoạch đã xong thì rebalance đầy đủ. Rebalance đầy đủ của bot có `buyPlan` **bán trước, mua sau** khi lệnh bán đã xong, bằng tiền đã thực về (lệnh bán khớp thiếu thì mua ít đi), nên tổng mua không bao giờ vượt tiền đã tới kỳ + tiền bán thật; bot không có `buyPlan` giữ cách cũ (bán và mua trong cùng bước).
- **Giá vốn bình quân gia quyền:** mua `cost += q·p + fee`; bán `realized += q·p − fee − cost·q/qty`, `cost −= cost·q/qty` (qty = số lượng trước lần bán).
- **Bán ≤ số đang giữ:** lệnh bán của mọi bot S6 bị kẹp về `holdings` (trước đây khối lượng bán tính bằng giá trị theo giá gần nhất chia cho bid × 0,997 nên có thể vượt số đang giữ khi bán gần hết một mã; snapshot hành vi cũ không đổi).
- **Thiếu vUSDC:** lệnh mua theo kế hoạch bị từ chối với cờ `insufficientMargin` của engine thì pause `INSUFFICIENT_BALANCE`, còn lại `ORDER_REJECTED` như cũ.
- **Sửa bot (`applyVersion`, mọi bot S6, kể cả config cũ):** giữ `holdings`, `cash`, `fees`, mốc rebalance (`round`, `rebalances`, `lastRebalanceAt`), giá vốn và tiến độ kế hoạch; **không mua lại khoản đầu tư**. Còn lệnh IOC chờ thì hoãn ("Applying v{n}"). Đổi tỷ trọng / ngưỡng thì cân bằng theo luật thường ở nhịp sau. Có `buyPlan`: `reserve = amountPerBuy × max(0, buyCount − buysDone)`, lần mua kế tính lại theo lịch mới; tắt Wait for a dip khi đang chờ thì mua phần còn chờ ngay. Thêm `buyPlan` cho bot đã mua một lần: không có tiền mới (kế hoạch coi như xong; `never` / `new_money` vì vậy dừng `BUDGET_DONE` ở nhịp sau). Bỏ `buyPlan`: phần reserve không được đầu tư. Bot chưa mua được gì (còn chờ giá lúc start) thì khởi tạo lại theo config mới. Đổi `investment` của bot không có `buyPlan` không thêm / bớt cash.

**Sell and stop (#615 PR2, DEC-409): chỉ bot Stock Index (`isStockIndexConfig`), logic thuần ở `packages/strategies/src/rebalancing/sell.ts`.**

- **Kích hoạt:** Stop với `closePosition: true` → `closeOnStop = true` → engine gửi `sellStop` một lần; bot `stopping` tới khi `state.sell.status = done`. Bot Rebalancing khác giữ tài sản như cũ.
- **Mỗi nhịp 60 s (timer có sổ lệnh), mỗi mã một lệnh:** limit IOC bán `min(holding, 25% × bidNotional 10 mức / bid)` ở `bid × (1 − 0,3%)` làm tròn lên theo tick, khối lượng làm tròn xuống theo `stepSize`, tag / clOrdID `close:sell:<asset>:<n>`. Không bao giờ bán quá `holdings` của bot. Lần bị trần cắt mà phần còn lại sẽ dưới mức tối thiểu thì bớt đúng một khối lượng tối thiểu để lần sau bán nốt.
- **Chờ:** mã còn lệnh chờ (gồm `unknown` chưa đối soát, quy tắc 7) không đặt phần kế; lệnh bán chỉ xong khi engine báo. Chỉ cần phía mua: sổ có bid mà không có ask vẫn bán (engine đọc riêng phía mua, `timer.bids`, DEC-416). Không có bid / đọc lỗi → "Waiting: no bids"; 25% phía mua < mức tối thiểu → "Waiting: order book too thin"; SoDEX báo symbol `HALT` (engine làm mới `rules.status` mỗi nhịp có sổ khi đang bán) → "Waiting: trading paused", chỉ tính vào 24 giờ (DEC-416); engine giữ lệnh vì market còn lệnh `unknown` chiến lược chưa được báo kết thúc → "Waiting: earlier order", thử lại nhịp sau (DEC-416). Mỗi lý do ghi một lần mỗi đợt chờ, mã khác bán tiếp. SoDEX từ chối (`orderReject.sodex = true`): không pause, chờ 5 phút, quá 3 lần thì thôi bán mã đó. DeskLabs tự chặn (`SELF_TRADE_BLOCKED`, `RISK_PER_TRADE`…): chờ 5 phút, không tính vào 3 lần (DEC-416).
- **Kết thúc:** không còn lệnh chờ và mọi mã chỉ còn phần lẻ dưới mức tối thiểu → "Sold and stopped" · "{total} vUSDC back in Spot. {dust} left below SoDEX's minimum." Quá 24 giờ (chờ lệnh còn bay tối đa thêm 15 phút) hoặc mọi mã còn lại đã bị từ chối 3 lần → "Stopped before selling everything" · "{total} vUSDC back in Spot. Not sold, still in your SoDEX Spot: {list}. …" + Needs attention. Mỗi lệnh có khớp → "Selling" · "{T}: sold {q}; {left} left.".
- **Trong lúc bán:** không mua (bỏ lần mua đang chờ giá bật lên, phần mua sau rebalance), không stop loss / take profit, không BUDGET_DONE, không áp version mới (`applyVersion` hoãn; version chờ thành `superseded` khi bot dừng).
- **Engine:** miễn DEC-255 chỉ cho lệnh Spot bán tag `close:sell:` của bot đang bán khi bot còn `stopping`; không gửi `close:sell:` ở market còn lệnh `unknown` của bot mà chiến lược chưa được báo kết thúc (`done_fed_at` null; lệnh đã bỏ cuộc và đã báo không chặn, DEC-416), báo chiến lược `orderReject` mã `EARLIER_ORDER_UNKNOWN`. `BotSummary.selling` thôi true khi state báo `sell.status = done` (DEC-416).
- **Phí mua spot (chưa xác minh, DEC-416):** repo không cho biết SoDEX thu phí lệnh mua spot bằng token cơ sở hay vUSDC (`fee` của fill không kèm đồng tiền; chỉ lịch sử import có `feeCoin`). Nếu là token cơ sở thì `holdings` cao hơn số thật và lần bán cuối có thể bị từ chối; engine chưa đọc số dư Spot thật nên chưa kẹp theo số dư. **[confirm]**

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Quote asset | USDC | USDC / USDT | — |
| 3 | Assets and weights | BTC 50 · ETH 30 · USDC 20 | 2–10 assets; total 100% | Weights must add up to 100%. |
| 3 | Rebalance when | Threshold | Threshold / Schedule | — |
| 3 | Threshold | 5% | 1–50%. Chỉ hiện khi Rebalance when = Threshold | Allowed 1–50%. |
| 3 | Rebalance every | Weekly | Daily / Weekly / Monthly. Chỉ hiện khi Rebalance when = Schedule. "Checked at 00:00 in your time zone"; Weekly = thứ Hai, Monthly = ngày 1 (DEC-67) | — |
| 3 | Investment | — | ≤ free Spot balance | More than your available Spot balance. |
| 3 | Initial buy | All now | All now / Over N hours. "Buy all at once, or spread over a few hours." Khoá sau khi tạo | — |
| 3 | Spread over | — | 2–72 hours. Chỉ hiện khi Initial buy = Over N hours. "Equal parts, one each hour. Allowed 2–72 hours." | Allowed 2–72 hours. |
| 4 | Max trade per rebalance | 25% | 1–100% of value | Allowed 1–100%. |
| 4 | Stop if value below | empty | Optional; < investment | Must be below the investment. |
| 4 | Take profit | empty | Optional | Must be above 0. |

Preview: số tài sản, số lệnh lúc start, tần suất kiểm tra, ngưỡng. Backtest: net result vs buy-and-hold, rebalances, fees, max drawdown.

---

## S7. Funding Arbitrage (`funding_arb`) · Spot + Perps · builder fee: chân perp cả hai chiều, chân spot khi bán

**Cách chạy:**
1. Chờ tới khi funding trung bình 7 ngày ≥ ngưỡng vào lệnh.
2. Mua spot và short perp **cùng khối lượng tài sản**, mỗi chân dùng một nửa vốn. Đặt hai chân gần như đồng thời; nếu một chân lỗi thì đóng chân còn lại và `pause(ORDER_REJECTED)`.
3. Mỗi kỳ funding: ghi funding nhận được.
4. Chênh **giá** spot / perp vượt "Max price gap between legs" thì không vào lệnh (chờ lần funding sau). Chênh **khối lượng** giữa hai chân vượt 0,5% (cố định, không có trên form) thì cân lại bằng chân perp. Chân đang có vị thế mà chưa có giá thì lãi / lỗ là "Not available", max loss không kích hoạt trên giá 0 (DEC-239).
5. Margin ratio dưới ngưỡng → chuyển margin từ chân spot **[confirm SoDEX có cho chuyển nội bộ giữa engine không]**.
6. Funding ≤ ngưỡng thoát trong 3 kỳ liên tiếp → đóng cả hai chân, quay về trạng thái chờ.
7. Lỗ chạm max loss → đóng cả hai chân và `stop`.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Asset | — | Assets with both spot and perp; xếp theo funding đã trả (DEC-160): tài sản thu đủ phí khứ hồi trong ≤ 72 h và dương ≥ 90% của 21 kỳ lên đầu, mỗi dòng ghi funding TB 7 ngày và số giờ thu đủ phí | Required. |
| 2 | Perp leg leverage | 1× | 1–3× | Above your 3.0× account cap. |
| 3 | Investment | — | Split 50/50 across engines; both balances checked | Needs balance on both engines. |
| 3 | Enter when funding ≥ | 0.0018% mỗi kỳ (= phí khứ hồi maker 0.124% / 72 kỳ 1 giờ, DEC-160) | > 0; % mỗi kỳ funding của market (mọi perp SoDEX hiện trả mỗi giờ) | Must be above 0. |
| 3 | Exit when funding ≤ | 0% | < entry; for 3 periods | Must be below the entry level. |
| 3 | Max price gap between legs | 0.5% | 0.1–5%; chênh giá spot / perp tối đa để vào lệnh | Allowed 0.1–5%. |
| 4 | Keep perp margin ratio above | 30% | 10–90% | Allowed 10–90%. |
| 4 | Max loss for this bot | 2% of investment | < investment | Must be below the investment. |

Preview: khối lượng chân spot, chân perp, phơi nhiễm ròng ≈ 0, funding trung bình 7 ngày. Backtest: funding collected, fees, periods in position, max leg gap.

---

## S8. TWAP (`twap`) · Spot hoặc Perps · builder fee: theo engine

**Cách chạy:** chia tổng khối lượng thành N lát bằng nhau; mỗi `duration / N` đặt một lệnh limit ở giá tốt nhất phía đối diện. Lát nào vượt price limit hoặc max slippage thì bỏ qua, rồi tuỳ cấu hình: dồn vào cuối, hoặc để không khớp. Hết lát hoặc hết thời gian → `stop(BUDGET_DONE)`. Với perps có tuỳ chọn reduce-only. Nếu SoDEX có TWAP native cho perps thì **[confirm]** có dùng thay không.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Market | BTC/USDT | Spot or perp | Required. |
| 3 | Side | Buy | Buy / Sell | — |
| 3 | Total size | — | ≤ available balance or position | More than your available balance. |
| 3 | Duration | 4 h | 5 min – 24 h | Allowed 5 min – 24 h. |
| 3 | Slices | 48 | Each slice ≥ min size | Slice below SoDEX minimum order size. |
| 3 | Price limit | empty | Optional | Must be above 0. |
| 3 | Reduce-only (perps) | Off | Off / On | — |
| 4 | Max slippage per slice | 0.3% | 0.05–5% | Allowed 0.05–5%. |
| 4 | If slices are skipped | Add to the end | Add to end / Leave unfilled | — |

Preview: khối lượng mỗi lát, khoảng cách, thời điểm kết thúc, loại lệnh. Backtest: avg fill vs arrival price, slices filled, fees, worst slice slippage.

---

## S9. Volume Maker (`volume_maker`) · Perps · **chỉ cho tài khoản được team bật (DEC-80)**

Hành vi và quy tắc bắt buộc ở `docs/VOLUME_MAKER.md` mục 17. Field:

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Contract | — | Any SoDEX perp (DEC-157) | Required. |
| Amount | Order size per side | 500 | ≥ SoDEX min size; post-only | Below SoDEX minimum order size. |
| Amount | Leverage | 5× | 1–40× and ≤ min(account cap, SoDEX market max) (DEC-99) | Allowed 1–40×. |
| 4 | Stop when costs reach (`costBudget`) | 300 | > 0; fees + realized + unrealized loss; warns at 80%, stops at 100% | Must be above 0. |
| 4 | Stop after this much volume (`volumeTarget`) | empty | Optional, > 0; bot stops when reached | Must be above 0. |
| Adv | Max open position (`maxInventory`) | empty = 2 × order size (DEC-100) | > order size | Must be above the order size. |
| Adv | Quote distance | 1.0 bp | ≥ 1 tick | Must be at least one tick. |
| Adv | Where to quote (`quoteLevel`) | 2 cho bot mới (#536, DEC-395); config đã lưu thiếu field = báo giá theo Quote distance như cũ, màn Edit hiện 0 | 0–20 tick lùi so với giá tốt nhất mỗi phía (0 = giá tốt nhất, DEC-135) | Allowed 0–20. |
| Adv | Refresh every | 3 s | 2–60 s | Allowed 2–60 s. |
| 4 | Position loss limit (`inventoryLossStop`) | empty | Optional, < budget; closes reduce-only. Chỉ hiện khi tắt Smart quoting (hoặc khi ô có giá trị / lỗi), trong khối "How your losses are capped"; giá trị đã lưu vẫn giữ và engine vẫn dùng (DEC-262) | Must be below the budget. |
| 3 | Close only at your entry price or better (`closeAtEntry`) · BETA | Off | Hint "Fees are not included in your entry price." Close order stays post-only reduce-only at max(best, entry) for long / min(best, entry) for short; after 30 min falls back to the normal close (DEC-227) | — |
| 3 | Pause on fast moves (`pauseOnFastMoves`) | Off | Price moves ≥ max(3 ticks, 2 bp) in 6 s → opening quotes pulled, reduce-only close kept, quote again after 15 s of calm (DEC-227) | — |
| Adv | Also stop at (`runUntil`) | No end time | No end time / End of the SoPoints season / A date I choose (kèm ô End date) | — |
| Adv | When the bot stops (`onStop`) | Close the position | Close the position (reduce-only) / Keep the position | — |

Bố cục form Create / Edit (DEC-295, 2026-11-17, không có canvas): "Stop when costs reach" và "Stop after this much volume (optional)" chung một hàng (hai cột từ md, xếp chồng dưới md). **Advanced settings** (nút thật có `aria-expanded` / `aria-controls`, đóng mặc định) gồm theo thứ tự: Also stop at (kèm End date) → khối "How your losses are capped" (kèm Position loss limit) → Max position → Where to quote → Refresh every → When the bot stops → Bot name (màn Create). Lỗi ở field trong Advanced thì section tự mở và đưa con trỏ tới field đó. Màn Create: bảng 3 bậc builder fee (`MmFeeCatalog`) nằm ngay dưới chart (cột trái; mobile ngay dưới chart trong form), luôn hiện cả khi mức do team đặt tay: custom = "Your builder fee {rate}" + câu `customFee`, không đánh dấu "You"; theo bậc = "You" ở dòng hiện tại; mặc định / chưa có volume = mức + bảng bậc. "Before it starts" chỉ giữ câu phí ngắn (bỏ bảng bậc); custom thì bỏ luôn câu bậc `feeMmTiers`.

Câu chữ form theo thiết kế "MM form explained" (DEC-262): nhãn / hint / đơn vị riêng của Market Making ở `createBot.fieldsByStrategy.volume_maker.<field>` trong en.json (thắng câu chữ chung `createBot.fields`); hint có số lấy theo order size, Stop when costs reach và max orders đang nhập, ô trống thì câu không có số. Section Risk tên "When to stop"; sau đó là khối "How your losses are capped" (Smart quoting bật: Stop when costs reach · Position cut · Max position; tắt: Position loss limit thay Position cut, kèm ô nhập). Max position đơn vị "orders", Where to quote (`quoteLevel`) đơn vị "steps back".

Form gọn (DEC-99): người dùng chỉ cần chọn market, order size, leverage và Stop when costs reach (trước là Stop if I lose); mọi field còn lại có mặc định trong schema. Preview: Balance needed (= max open position / leverage, cùng công thức `requirementOf`), Biggest position, Stops if you lose. Không ước tính chi phí theo khối lượng. Trading Agent hiện sổ lệnh trực tiếp, đánh dấu lệnh của bot là "YOU". Backtest: volume made, net cost (kèm chi phí trên mỗi 1 triệu USD), maker share, max inventory reached.

**Snapshot báo giá trên các dòng Decisions về báo giá (#230, DEC-312, 2026-11-18).** Các event "Order requests", "Smart quoting adjusted" / "Smart quoting back to normal", "Quotes paused on a fast move", "Quoting again after a fast move", "Closing at the best price", "Ask pulled" / "Bid pulled", "Position cut" có thêm `bot_events.payload.quote` (cạnh `payload.orders` của DEC-279), schema zod `mmQuoteSnapshotSchema` (`@drift/shared/mm-quote`, `v: 1`, < 1 KB, khoảng 650–700 byte với 2 lệnh): `reason` (`first` / `refresh` / `requote` / `book_moved` / `pulled` / `cut` / `fast_pause` / `sample` = bước không báo giá, chỉ có dòng "Order requests" mỗi phút); `sides` (phía được đặt / huỷ để báo giá lại / rút trong bước); `fair` (giá Binance quy đổi `price`, `ageMs` theo giờ Binance, `used` = còn mới ≤ 1,5 s và bật Smart quoting, `clampBp` = lề 0,5 bp khi `used`, `clamps` = số lệnh mở bị kẹp lùi ra trong bước); `book` (bid / ask / mid SoDEX, `ageMs`, `last` = giá khớp gần nhất); `quote` (`level` theo sổ hoặc `distanceBp` của config cũ); `inv` (`position` có dấu, `entry`, `notional` = |vị thế| × giá, `maxUsd`, `maxOrders`); `smart` (`on`, `sig` = chữ ký điều chỉnh đang áp dụng, `fastPause`); `orders` (tối đa 4: `id` = clOrdID, `side`, `role`, `st` = `new` / `cancel` / `live` / `pulled`, `price` (null = market), `size`, `bp` = (giá − mid SoDEX) ÷ mid × 10 000, `fairBp` = (giá − giá Binance) ÷ giá Binance × 10 000). Vì huỷ rồi mới đặt (DEC-257), lệnh mở mới thường được đặt ở bước SoDEX xác nhận huỷ (không có dòng Decisions); snapshot của bước báo giá ghi lệnh bị huỷ (`cancel`) và bối cảnh lúc quyết định, giá lệnh mới tra ở bảng `orders`. Chỉ gắn vào dòng Decisions có sẵn (không thêm dòng mới); chỉ dựng khi `StepContext.decisionPayload` (engine bật; backtest / Review this run / What-if không); không đổi lệnh, câu Decisions hay state (test so sánh có / không snapshot). Snapshot sai schema thì engine bỏ riêng nó (log warn), vẫn ghi quyết định. Dành cho trang team "Signal Analysis › MM" (#220): API bot detail và export **không** gửi field này, web không import schema (`fairBp` / `clampBp` là marker của check:bundle). **Retention (#259, DEC-363):** sau 45 ngày (`SIGNAL_SNAPSHOT_RETENTION_DAYS`, tính theo `bot_events.occurred_at`) scheduler bỏ khoá `payload.quote`; dòng Decisions và phần còn lại của payload giữ nguyên.

**Bối cảnh lúc đặt trên mọi lệnh (#233, cùng DEC).** Mỗi lệnh Market Making (mở, đóng, cắt, đóng lúc dừng, đóng vị thế lẻ; kể cả bot tắt Smart quoting và lệnh mở đặt lại ở bước SoDEX xác nhận huỷ, không có dòng Decisions) có cột `orders.context` (jsonb, migration 0042), schema zod `mmOrderContextSchema` (`@drift/shared/mm-quote`, `v: 2` từ #229, khoảng 200–230 byte; lệnh cũ `v: 1` vẫn đọc được): `reason` (như snapshot báo giá, thêm `stop` / `dust`; lệnh đặt ở bước xác nhận huỷ là `requote`), `mid` (mid sổ SoDEX; không có sổ thì giá khớp gần nhất, khi đó `bid` / `ask` null), `bid`, `ask`, `bookAgeMs` (v2, #229: tuổi sổ SoDEX lúc đặt, cùng cách tính `book.ageMs` của snapshot báo giá; null khi `bid` / `ask` null; lệnh v1 không có), `fair` + `fairAgeMs` (giá Binance quy đổi gần nhất, chỉ Smart quoting nhận), `level` (`quoteLevel`, null = theo bp), `bp` = (giá − mid) ÷ mid × 10 000, `fairBp` = (giá − fair) ÷ fair × 10 000 (chỉ khi fair còn mới ≤ 1,5 s), `pos` (vị thế theo sổ của bot), `smart`, `sig`, `fastPause`. Chiến lược gắn vào action `place` (`context`, không nằm trong `OrderIntent` nên không bao giờ tới SoDEX) khi `StepContext.decisionPayload`; engine parse lại bằng zod và ghi cùng câu lệnh insert dòng `unknown` trước khi gửi (không thêm lần ghi, không đổi lệnh); sai schema thì ghi null (log warn). API (bot detail, `/api/v1/orders`, fills, export, MCP) không gửi cột này. Volume Farm không ghi `orders.context`: mỗi lệnh vào đã có snapshot đầy đủ ở dòng Decisions (`payload.signal`, nối qua `payload.orders`). **Retention (#229, DEC-319):** sau 45 ngày (`SIGNAL_SNAPSHOT_RETENTION_DAYS`, tính theo `orders.created_at`) scheduler đặt `orders.context` về null; dòng lệnh giữ nguyên.

## S10. Volume Farm (`volume_farm`) · Perps · builder fee: mọi lần khớp · **chỉ cho tài khoản được team bật (DEC-80)**

Quy tắc của Market Making (VOLUME_MAKER.md mục 17.3) không áp dụng cho chiến lược này (DEC-101). Tên hiển thị: "Volume Farming" → "Scalp Farming" (DEC-102) → "Volume Builder" (DEC-116) → "Volume Farm" (DEC-120); strategy id giữ `volume_farm`. Logic là Volume Farm gốc (FarmMicro của apex, DEC-80): mỗi lượt một vị thế, vào post-only trong spread theo tín hiệu nến 1 phút + sổ lệnh; tồn kho ròng (`netExposure` = Σ long − Σ short của các lượt đã đóng, theo giá trị lệnh vào) vượt một lệnh lớn nhất (`orderSizeMaxUsd`) thì đi theo hướng làm giảm lệch: dương thì short, âm thì long (Decisions "Went {side} to balance long and short volume."; #285 sửa DEC-80, trước đây đi ngược lượt trước nên lệch có thể tăng thêm). Reverse không đảo lượt cân này và không kiểm chặn ngược xu hướng của DEC-158 trên nó; mỗi bước `netExposure` được chặn trong ± 2 × `orderSizeMaxUsd`, để bot đã tích lệch lớn theo lỗi cũ chỉ cân vài lượt rồi quay lại theo tín hiệu; cỡ lệnh và thời gian giữ ngẫu nhiên trong khoảng. Thoát theo thứ tự: SL % (market) → lãi trước phí ≥ max(TP USDC, 1.5 × phí khứ hồi) → max hold → sau 10 s lãi ≥ 3 × phí khứ hồi của lượt → hết thời gian giữ ngẫu nhiên. Early exit (10 s, `earlyProfitFees` 3, DEC-130) là mặc định của schema, không hiện trên form; config cũ có `earlyProfitUsd` thì ngưỡng = max(mức USDC đó, 3 × phí). Khi bật lệnh taker (mặc định tắt từ DEC-130): sau 3 lần post-only không khớp thì dùng market (1–10). **Stop loss trên SoDEX** (DEC-118, DEC-125): lệnh vào khớp là đặt stop gốc trên sàn (mark price, đóng cả vị thế) ở SL của bot lùi thêm 0.1% giá vào. Dời lên theo nấc, theo lãi lớn nhất đã đạt, tính bằng bội số G = khoảng hoà vốn (phí vào + phí taker ra + 0.01% trượt giá): 3 G → điểm vào lệnh; 4 G → hoà vốn; 6 G → khoá lời, bám giá tốt nhất cách 2 G, không thấp hơn hoà vốn. Không bao giờ lùi lại; mỗi nấc ghi Decisions một lần; SoDEX tự huỷ stop khi vị thế đóng. Decisions "Enter long/short" ghi giá đặt lệnh, "Closed" ghi giá vào → giá ra. Phần scalp theo ATR (DEC-102), taker only (DEC-116) và pause khi lệnh vào market bị từ chối (DEC-117) đã bỏ (DEC-120). **Review this run** (DEC-131): trên trang bot, chạy lại lối thoát trên lệnh vào thật với 135 bộ tham số; chỉ đề xuất khi tốt hơn rõ ràng (khoảng tin cậy 95%), "Use these settings" tạo version mới nguồn `ai`.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Markets (`markets`) | Mọi market của trader mà SoDEX có | 1–20 market Perps, không trùng; người dùng bỏ tick được (DEC-226); khoá sau khi tạo; `maxExposure` và `maxLoss` tính trên tổng. Trader giao dịch ở market không có trong bot → không bao giờ mở lệnh, ghi "Skipped" (`market_off`, không gửi tin) | Pick at least one market. / Up to 20 markets. / Each market once. |
| 2 | Leverage | Mức SoDEX đang đặt cho market của account, tối đa 25×; không biết thì 25× (DEC-133, DEC-265) | 1× to the SoDEX market max | Above the SoDEX maximum of N× for this market. |
| 3 | Order size (Min / Max; `orderSizeMinUsd` / `orderSizeMaxUsd`) | 100 / 200 (DEC-133) | Position value per trade, random in range; min ≥ SoDEX min size. Một nhóm "Order size" hai ô "Min" · "Max" (tên cho trình đọc màn hình "Order size, min" / "Order size, max") | Below SoDEX minimum order size. / Must be at least the minimum size. |
| Adv | Hold at least / at most | 180 s / 300 s | 10–3600 s, random in range; at most = hard time stop | Allowed 10–3600 s. / Must be at least the minimum hold. |
| Adv | Reverse the signal | Off | Chỉ đảo hướng của tín hiệu, không đảo lượt cân long / short (#285). Không bao giờ vào ngược xu hướng 5 phút, kể cả sau khi đảo (DEC-158) | — |
| Adv | Only trade sideways | Off | Chỉ vào lượt mới khi regime 5 phút là SIDEWAY; lượt đang mở vẫn thoát như thường (DEC-158) | — |
| Adv | Stop loss on SoDEX | On | Stop gốc trên sàn; dời về hoà vốn khi lãi đủ | — |
| 4 | Take profit (`tpUsd`) | 0.5 USDC | Lãi trước phí; không dưới 1.5 × phí khứ hồi | Must be above 0. |
| 4 | Stop loss (`slMarginPct`) | 25% of margin | 1–90% margin như SoDEX TP/SL (% giá = % margin ÷ đòn bẩy); market; hint ≈ % giá và USDC | Allowed 1–90%. |
| 4 | Max loss for this bot | 10 USDC cho bot mới, như Stop when costs reach của Market Making (DEC-295; giá trị khởi đầu của form, schema vẫn bắt buộc; bot / draft đã có giá trị giữ nguyên) | Net loss (realized + fees + funding); stops and closes | Must be above 0. |
| 4 | Stop at volume | empty | Optional | Must be above 0. |
| 4 | Weekly cost cap (`weeklyCostCap`) | empty | **Chỉ bot Ondo Perps, tuỳ chọn (DEC-426); bot SoDEX không nhận** (DEC-423). Bỏ trống thì bot chỉ dừng theo `maxLoss`. Tổng phí gộp trong tuần thưởng Ondo (thứ Ba 00:00 UTC tới thứ Ba sau); đạt trần thì pause `WEEKLY_COST_CAP` trước lượt mới, lượt đang mở vẫn thoát. Chưa có ô trên form (DEC-426), chỉ đặt qua API | Only for Ondo Perps. |
| Adv | Wait between trades | 30 s | 0–3600 s | — |
| Adv | Max spread | 10 bp | Skips entries above | Allowed 0.1–500 bp. |
| Adv | Use taker orders / Market orders after (misses) | Off / 3 | 0–10 (0 = mọi lệnh vào / thoát là market ngay khi bật taker, DEC-259) | Allowed 0–10. |

Bố cục form Create / Edit (DEC-295, 2026-11-17, không có canvas): Order size (Min · Max) và Leverage chung một hàng từ md; dưới md Min · Max vẫn cạnh nhau, Leverage xuống dưới. "Max loss for this bot" và "Stop at volume (optional)" chung một hàng (xếp chồng dưới md). **Advanced settings** (cùng component với Market Making, đóng mặc định) gồm theo thứ tự: Hold at least / at most → Reverse the signal → Only trade sideways → Stop loss on SoDEX (toàn bộ section Strategy cũ) → Margin mode → Wait between trades → Move stop to break-even at → Max spread → Early profit / after → Use taker orders → Market orders after → Bot name (màn Create). Lỗi ở field trong Advanced (kể cả khi Save / Start) thì section tự mở, cuộn tới và focus field đó.

**Sổ lệnh thời gian thực và chờ khi bị từ chối (2026-11-17).** (1) Giá post-only vẫn theo DEC-82 (mua = ask − 1 tick, bán = bid + 1 tick), nhưng giá tốt nhất lấy từ WS `bookTicker` của SoDEX (`md.<market>.book`, cùng nguồn với Market Making, DEC-248), engine giữ giá mới nhất trong bộ nhớ và đưa vào bot trước mỗi bước, tính tuổi theo giờ nhận thật; sổ REST 3 s chỉ còn là dự phòng và nguồn độ dày (DEC-298). Tối đa 5 market Volume Farm ngoài top 30 ∪ market MM có giá WS; market khác chạy như DEC-82. (2) Sổ (WS hoặc bản đọc REST) cũ hơn **1,5 s** thì không đặt / đặt lại lệnh vào post-only, chờ sổ mới; Decisions "Waiting" · "Waiting for a fresh SoDEX price before placing a post-only order." một dòng mỗi đợt chờ. Khi đang có nguồn WS (tin trong 60 s), lệnh vào không bao giờ đặt theo giá gần nhất ± 1 tick; không có nguồn WS thì như DEC-82. Lệnh thoát không bao giờ bị chặn: sổ cũ thì dùng dự phòng của DEC-82. (3) Lệnh vào bị SoDEX từ chối vì lý do khác post-only / chặn tự khớp / thiếu margin: chờ 5 s, 15 s, rồi 60 s (giữ 60 s) trước lần vào kế tiếp, về 0 khi SoDEX nhận hoặc khớp lệnh vào; mỗi nấc một dòng Decisions "Waiting" · "Order refused by SoDEX: {reason}. Retrying in {n}s." (DEC-299). Thiếu margin vẫn do engine pause (DEC-290); lệnh vào market bị từ chối 3 lần vẫn pause (DEC-259). (4) Bảng Volume › Execution quality: "Post-only misses" tách khỏi "Other rejects", thêm "Round fill rate" = lượt có lệnh vào post-only khớp ÷ số lượt vào bắt đầu bằng post-only (DEC-300).

**Sửa bot đang chạy (DEC-304, 2026-11-17).** Version mới chỉ áp khi bot phẳng và không có lệnh vào / thoát: lượt đang mở chạy tiếp theo version cũ (stop trên SoDEX giữ nguyên, không huỷ lệnh nào) tới khi đóng, bot không mở lượt mới trong lúc chờ. Bot đang pause thì version chờ tới khi bot chạy lại và lượt đóng. Decisions "Applying v{n}" · "Waits until the open trade closes; v{old} keeps managing it. No orders were cancelled." (một lần mỗi version; không ghi khi bot đang dừng). Màn Edit: "What happens when you apply" = "If a trade is open, it finishes on the current settings first. The new settings start once the bot is flat."; version chờ lấy từ server ("Applying v{n}…", form khoá, dựng trên version chờ), kèm dòng "v{next} starts after the open trade closes. Until then the current settings manage it." / khi pause "The bot is paused, so v{next} waits. It starts after the bot is running and the open trade closes." (chờ duyệt câu chữ; cùng dòng ở trang bot). Áp xong như DEC-38 (sổ cái phiên mới, max loss / volume tính lại), nhưng fill đến muộn của lệnh version cũ vẫn vào sổ cái. Stop khi version còn chờ: version đó thành `superseded`; Start lại chạy với config mới nhất. Cân khối lượng long / short (DEC-80) giữ nguyên; chỉ đổi câu Decisions. Vị thế SoDEX lệch sổ cái do kiểm tra vị thế chung của engine xử lý (PR riêng).

**Snapshot tín hiệu mỗi lượt vào (#221, DEC-311, 2026-11-18).** Mỗi event "Enter long" / "Enter short" engine ghi thêm `bot_events.payload.signal` (cạnh `payload.orders` của DEC-279), schema zod `vbSignalSnapshotSchema` (`@drift/shared/vb-signal`, `v: 1`, < 1 KB, khoảng 620 byte): `direction` (hướng tín hiệu), `side` (hướng bot vào), `score`, `confidence`, `regime`, `components` (`candleMomentum`, `wickRejection`, `volumeAcceleration`, `tradePressure`, `orderbookImbalance`; 4 chữ số), `spreadBps`, `reason`; cờ `reversed` (Reverse the signal bật trong config) và `balanced` (hướng do cân long / short của DEC-80, không theo tín hiệu); từ #285 Reverse không đảo lượt cân, nên lượt bị đảo thật là `reversed && !balanced`; `price`: `bid` / `ask` / `mid` / `last` (giá tick gần nhất) / `mark` (luôn null: engine chưa gửi mark cho Volume Farm) / `bookAgeMs`, `chg1mBps` / `chg3mBps` / `chg5mBps` = (giá lúc quyết định − giá đóng của nến 1 phút đã đóng gần nhất có giờ đóng ≤ lúc quyết định − k phút) ÷ giá đóng đó × 10 000, giá lúc quyết định = mid (không có thì last), null khi không có nến trong k + 2 phút; `order`: `clOrdID`, `price` (null = market), `size`, `usd`, `holdSecs`, `entryTry` (k của `vf:<n>:in:<k>`), `taker`. Chỉ dựng khi `StepContext.decisionPayload` (engine bật; backtest / Review this run / What-if không); không đổi lệnh, câu Decisions hay state (test so sánh có / không snapshot). Snapshot sai schema thì engine bỏ riêng nó (log warn), vẫn ghi quyết định. Dành cho trang team "VB Signal Analysis" (#220): API bot detail và export **không** gửi field này, web không import schema (tên thành phần là marker của check:bundle). **Retention (#229, DEC-319):** sau 45 ngày (`SIGNAL_SNAPSHOT_RETENTION_DAYS`, tính theo `occurred_at`) scheduler bỏ `payload.signal` khỏi event; dòng Decisions và `payload.orders` giữ nguyên.

Preview: không có. Backtest: 5D / 30D trên nến 1 phút (BACKTEST.md mục 11.2). Agent: Decisions "Enter long/short", "Skipped entry" (chỉ khi lý do đổi), "Stop loss set on SoDEX", "Stop loss on SoDEX moved to break-even", "Closed long/short" kèm lãi ròng sau phí.

## S11. AI Adaptive DCA (`adaptive_dca`) · Perps · builder fee: mọi lần khớp · **thử nghiệm, chỉ cho tài khoản được bật AI Desk (DEC-107)**

Quy tắc đầy đủ (vào lệnh, Continue / Reduce / Exit, hoà vốn, thứ tự ưu tiên) ở `docs/AI_ADAPTIVE_DCA.md` mục 3. Vốn cần = Max position / đòn bẩy. Reduce: ngừng thêm, take profit về giá hoà vốn của chu kỳ (gồm phí, funding, phí lệnh đóng). Exit: regime ngược liên tục ≥ 4 giờ. Max loss và hard stop luôn ưu tiên.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Markets (`markets`) | Mọi market của trader mà SoDEX có | 1–20 market Perps, không trùng; khoá sau khi tạo; `maxExposure` và `maxLoss` tính trên tổng | Pick at least one market. / Up to 20 markets. / Each market once. |
| 2 | Direction | Long | Long / Short | — |
| 3 | First order / Extra buy size | 100 / 100 | Position value, leverage included; ≥ SoDEX min size | Below SoDEX minimum order size. |
| 3 | Leverage | 2× | 1× to the SoDEX market max | Above the SoDEX maximum of N× for this market. |
| 3 | Leverage per market (`leverageByMarket`) | — (dùng `leverage`) | Tuỳ chọn, `{market: int}`, key ⊆ `markets`; mỗi market trong [1, min(SoDEX max, 5, trần Risk Center)]; khoá sau khi tạo (form Edit không gửi thì giữ nguyên). Engine đặt đòn bẩy theo từng market (DEC-226) | Market is not in this copy bot. / Up to 5× when you copy. |
| 3 | Max extra buys / Spacing | 4 / 2× ATR | 1–10 / 0.5–10× ATR 5 phút đã đóng, đo lại mỗi lần đặt | Allowed 1–10. / Allowed 0.5–10×. |
| 4 | Take profit / Hard stop | 1.5% / 8% | 0.2–20% / 1–50% | Allowed 0.2–20%. / Allowed 1–50%. |
| 4 | Max position (`maxExposure`) | 1,000 | Giá trị danh nghĩa theo giá vốn, ≥ first order; chạm trần thì không thêm lệnh | Must be at least the first order. |
| 4 | Max loss for this bot | 150 | Net loss; stops and closes | Must be above 0. |
| Adv | Size multiplier | 1.5× | 1–2× | Allowed 1–2×. |
| Adv | Entry RSI | 45 | 10–90 | Allowed 10–90. |
| Adv | Wait after an exit | 30 min | 0–1440 min | Allowed 0–1440 min. |
| Adv | Margin mode | Isolated | Cross / Isolated | — |

Agent: thẻ AI Adaptive DCA (regime, quyết định gần nhất, ATR, RSI, số lệnh thêm, vị thế / trần, chu kỳ chốt lãi, số lần Exit sớm); Decisions "Cycle N started", "Extra buy k filled", "Holding", "Reduce", "Continue", "Exit", "Hard stop", "Cycle N took profit / closed". Backtest: 5D / 30D trên nến 1 phút.

## S12. Copy Trade (`copy_trade`) · Perps · builder fee: mọi lần khớp · **thử nghiệm, chỉ cho tài khoản được bật AI Desk (DEC-161)**

Một bot copy **một** ví (SoDEX hoặc Hyperliquid) trên **nhiều** market Perps của SoDEX (`markets`, DEC-163; config cũ có `market` vẫn đọc được). Chỉ copy vị thế ví đó mở sau khi bot start. Mở / tăng: IOC limit tại giá fill của ví ± Max price move, giá chạy quá thì bỏ qua. Giảm / đóng: market reduce-only, luôn thực hiện. Tăng / giảm theo tỷ lệ vị thế của ví. Vốn cần = Max position / đòn bẩy. Không chạy chung market với bot thật khác trên cùng account. Chi tiết: DEC-161.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| 2 | Wallet to copy (`leaderAddress`) | — | `0x` + 40 hex; khoá sau khi tạo; không phải ví của chính mình | Enter a wallet address (0x…, 42 characters). / You can't copy your own wallet. |
| 2 | Markets (`markets`) | Mọi market của trader mà SoDEX có | 1–20 market Perps, không trùng; khoá sau khi tạo; `maxExposure` và `maxLoss` tính trên tổng | Pick at least one market. / Up to 20 markets. / Each market once. |
| 2 | Direction | Follow | Follow / Inverse | — |
| 3 | Copy size (`sizing`) | Fixed amount | Fixed amount / Share of wallet | — |
| 3 | Amount per position (`fixedNotional`) | 100 | Khi Fixed; ≤ Max per order | Required. / Must not exceed the max per trade. |
| 3 | Share of the wallet's size (`ratioPct`) | — | Khi Share; 0.01–100% | Allowed 0.01–100%. |
| 3 | Leverage | 2× | 1× to the SoDEX market max | Above the SoDEX maximum of N× for this market. |
| 4 | Max per order (`maxNotionalPerTrade`) | 200 | Trần một lệnh mở / tăng | Must be above 0. |
| 4 | Max position (`maxExposure`) | 1,000 | ≥ Max per order | Must be at least the max per trade. |
| 4 | Stop loss / Take profit | — | Tuỳ chọn; 0.5–90% / 0.5–500% từ giá vốn | Allowed 0.5–90%. / Allowed 0.5–500%. |
| 4 | Max loss for this bot | 150 | Net loss; stops and closes | Must be above 0. |
| Adv | Max price move (`maxSlippagePct`) | 0.3% | 0.05–2% | Allowed 0.05–2%. |
| Adv | Margin mode | Isolated | Cross / Isolated | — |

Decisions: "Copy" (leader opened / flipped / added / cut; size cut by liquidity), "Skipped" (late, price moved, no fill, below min size, rejected, not enough liquidity, trader too fast to copy, market not in the bot: "Not copied: this market isn't in your copy bot."), "Catch up", "Stop loss", "Take profit", "Paused", "Copy stopped".

Hạn mức tín hiệu (DEC-163 mục 5, 9; DEC-169): tín hiệu mở / tăng có thể kèm `allowance` (USD) cho từng bot do marketdata phân bổ: tổng mọi bot copy cùng leader × market ≤ 50% độ sâu sổ SoDEX phía bot sẽ ăn, trong khoảng Max price move nhỏ nhất; trader không còn đạt minHoldFilter → mọi hạn mức 0. Giảm / đóng không bị hạn mức.

### S12.1 Copy Trading v1: luồng người mới (DEC-163, thay một phần DEC-161)

Thiết kế: canvas "AI Desk redesign", hàng "Copy Trading v1" (artboard `Leaders`, `WalletStats`, `CopyBot`, `CopyReview`, `WhaleWatch`). Câu chữ chép theo artboard.

- **Leader:** chọn từ Find traders (Hyperliquid), không dán địa chỉ. Một bot = một trader × **nhiều market**: mặc định mọi market của trader mà SoDEX Perps có. Market trùng bot thật khác cùng account → bỏ market đó, báo ở bước Review (không chặn start). Market mới sau khi start → không tự thêm, báo ở Following.
- **Bước Budget and safety** chỉ hỏi Budget và mức an toàn; form điền field S12 như sau (`sizing = fixed`):

| Mức | Leverage | `fixedNotional` = `maxNotionalPerTrade` | `stopLossPct` | `maxLoss` |
|---|---|---|---|---|
| Careful | 1× | 25% × `maxExposure` | 5% | 10% × budget |
| Balanced (mặc định) | 2× | 25% × `maxExposure` | 10% | 20% × budget |
| Bold | 3× | 40% × `maxExposure` | 15% | 30% × budget |

  `maxExposure` = budget × leverage. Advanced: Direction, Max price move (`maxSlippagePct`), Margin mode, Take profit.

  **Chọn market và đòn bẩy theo market (DEC-226, artboard `CopyMarkets`):** mặc định tick mọi market; bỏ tick được, tối thiểu 1. Đòn bẩy mặc định theo mức an toàn, hạ về trần ở market SoDEX cho thấp hơn (không bỏ market); "Set per market" mở −/+ từng market trong [1, min(SoDEX max, 5, trần Risk Center)]. Đòn bẩy không đổi cỡ mỗi lệnh (`fixedNotional` như bảng trên, nhưng không vượt `maxExposure`). **`maxExposure` = budget × đòn bẩy THẤP NHẤT trong các market đã chọn** (PM chốt, thay quy tắc 5 của CopyMarkets.md): ký quỹ không bao giờ vượt budget; vốn yêu cầu = budget. Mỗi dòng hiện ký quỹ mỗi vị thế (= cỡ lệnh ÷ đòn bẩy), khoảng cách thanh lý ước tính (Isolated, chiều xấu hơn của long / short; Cross hoặc thiếu bậc margin → "Not available") và số episode đã đóng của trader ở market đó trong 30 ngày (`LeaderStats.episodesByMarket`; bản ghi cũ chưa có → "Not available").
- **Max price move** tính từ giá SoDEX lúc nhận tín hiệu (DEC-162), không từ giá fill trên Hyperliquid.
- **Thanh khoản:** mỗi tín hiệu mở / tăng, tổng notional của mọi bot copy cùng trader × market ≤ 50% độ sâu sổ SoDEX phía đối diện trong khoảng Max price move; vượt thì chia theo tỷ lệ, phần dưới min size → "Skipped" (thanh khoản). Giảm / đóng không bị giới hạn.
- **minHoldFilter:** typical hold 30 ngày ≥ 15 phút; không đạt lúc start → chặn; mất điều kiện sau này → ngừng mở mới, vẫn giảm / đóng, báo người dùng.
- **Chỗ copy realtime:** tối đa 8 trader Hyperliquid toàn hệ thống (1 IP, DEC-163 mục 10). Trader đã có người copy luôn copy được; đầy thì nút thành "Follow · copy later".
- **Không có** "Try with fake money" cho Copy Trade (DEC-105).


## S13. News Signal (`news_signal`) · Perps · builder fee: mọi lần khớp (0.01%, DEC-360) · **chỉ mainnet, tạo từ trang Signal research**

Bot tiền thật chạy theo tín hiệu tin tức dùng chung (`news_signals`, #419). Bot được tạo mới từ một Signal research version mà user thấy được, bằng hộp thoại "Start bot from a version": trình sửa version có sẵn, điền sẵn config của version, thêm các ô của bot. Không có thẻ ở Strategy Lab, không nằm trong `BOT_STRATEGIES`. **Không có backtest**: `backtest()` ném `BacktestNotSupportedError`, service backtest trả `unavailable` / `not_supported`. Lý do là tín hiệu đến từ tin tức, không suy ra được từ nến. Module: `packages/strategies/src/news-signal`. Schema: `newsSignalConfigSchema` (`packages/shared/src/signal-research/news-signal.ts`).

Câu chữ theo mockup đã duyệt ("Start bot from a version", bản online https://claude.ai/artifact/78mjJu1uaiZgjQnGTScB7q). Các field của version (loại tin, TP / SL multiple, nguồn trễ…) giữ label của trình sửa version.

| Step | Field | Default | Rule / help text | Error message |
|---|---|---|---|---|
| — | Version | version đang chọn | Chỉ chọn version mà user thấy được (team hoặc My versions); config được chép sang bot, version gốc vẫn chạy. Lưu ở `bots.signal_version_id` | — |
| — | SoDEX account | account đã kết nối | Phải đã approve builder fee | — |
| 2 | Markets (`assets`) | như version | All / Only these / All except + Crypto / Stocks; **chỉ được thu hẹp** so với version (`narrowsVersion`, kiểm ở API và engine) | — **[confirm]** câu lỗi khi mở rộng |
| 2 | Min level (`minLevel`) | như version | Low / Medium / High; **chỉ được nâng** | — **[confirm]** |
| 3 | Size per trade (`sizeUsdc`) | — | > 0, ≤ 200 USDC (`NEWS_SIGNAL_LIVE_MAX_USDC`); engine còn kiểm giá trần × khối lượng ≤ 200 | Must be above 0 / Above the 200 USDC cap |
| 3 | Leverage (`leverage`) | 1× | Cố định 1× (`z.literal(1)`), engine `setLeverage(1)`, margin isolated | — |
| 4 | Max open trades (`maxOpenTrades`) | như version | 1–1000 | như trình sửa version |
| 4 | Max new trades a day (`maxNewTradesPerDay`) | như version | 1–1000 hoặc Off; đếm theo ngày UTC | như trình sửa version |
| 4 | Opposite news (`onOppositeNews`) | Keep the trade | Keep / Close; không bao giờ đảo vị thế | — |

**Edit (#469, DEC-377).** Settings › Edit lưu thành version mới của bot, qua route chung `POST /api/v1/bots/:id/versions` (Idempotency-Key, 2FA như Start, cờ + quyền Signal Research). Chỉ sửa được 5 field: Leverage, Position size, Max open trades, Markets (chỉ thu hẹp version gốc), Min level (chỉ nâng); field khác khác version đang chạy → 400 `VALIDATION_FAILED` `fieldErrors.{field}: ["locked"]`. Không đổi version gốc hay account. `leverage_conflict` kiểm lại. Đang có version `pending` (Applying) hoặc bot đang chuyển trạng thái → 409 `BOT_STATE_CONFLICT` (`reason: "applying"` cho trường hợp đầu). Response kèm `balance` (margin isolated theo config mới = size × Max open ÷ đòn bẩy, so với margin còn dùng được); thiếu chỉ cảnh báo, không chặn lưu. Engine áp như mục 7.4 DOMAIN.md: không huỷ lệnh nào, Decisions "Applied v{n}" · "New signals use v{n}. {k} open trade keeps the settings it opened with." / "{k} open trades keep the settings they opened with." / k = 0: "New signals use v{n}.". Đòn bẩy mới chỉ được đặt khi mở lệnh kế tiếp ở market đó; market còn lệnh mở của bot thì tín hiệu mới bị bỏ (`NEWS_TRADE_ALREADY_OPEN`) nên không bao giờ đổi đòn bẩy trên vị thế đang mở (DEC-58); vị thế khác thiết lập ngoài bot → `LEVERAGE_NOT_SET`.

**Lọc tín hiệu theo từng bot**, theo thứ tự. Mỗi lần bị loại, engine ghi `news_signal_deliveries` với reason code tương ứng:
1. Tín hiệu đã xử lý thì không làm gì.
2. Bot pause, hoặc đang Stop: `BOT_PAUSED`.
3. Tín hiệu quyết định trước lúc Resume: `MISSED_WHILE_PAUSED`.
4. Quá 120 s tính từ `decided_at`: `SIGNAL_STALE`. Đúng 120 s vẫn còn hạn.
5. Loại tin bị tắt: `NEWS_TYPE_OFF`.
6. Market không thuộc bot: `ASSET_NOT_IN_BOT`.
7. Level thấp hơn Min level: `LEVEL_TOO_LOW`.
8. Nguồn trễ quá `maxSourceDelayMinutes`: `SOURCE_LATE`.
9. Story đã vào lệnh trong 7 ngày: `SAME_STORY`. Story chưa vào lệnh mà bài đầu đã quá 2 giờ: `STORY_TOO_OLD`.
10. Bot đã có lệnh ở market đó:
    - cùng chiều: `NEWS_TRADE_ALREADY_OPEN`;
    - ngược chiều với Keep: `NEWS_TRADE_ALREADY_OPEN`;
    - ngược chiều với Close: đóng lệnh bằng market (`OPPOSITE_NEWS`).
11. Bot khác cùng account đang có lệnh ở market đó: `ACCOUNT_MARKET_BUSY`.
12. Chạm Max open: `LIMIT_OPEN`. Chạm Max mỗi ngày: `LIMIT_DAY`.
13. Không có biến động thường gặp theo giờ giữ của loại tin: `NOT_ENOUGH_HISTORY`.
14. Không có giá:
    - thiếu sổ lệnh: `NO_BOOK_DATA`;
    - thiếu market rules: `NO_SODEX_PRICE`.
15. TP < `minTpCostMultiple` × chi phí khứ hồi (taker + builder, cộng spread): `TOO_THIN_TO_TRADE` hoặc `MOVE_TOO_SMALL_FOR_COST`.
16. Vượt trần 200: `NEWS_CAP_EXCEEDED`. Dưới min size SoDEX: `BELOW_MIN_ORDER_SIZE`.

**Lệnh:**
- **clOrdID:** `clOrdId(botId, seq, tag, attempt)`.
  - `seq` là số thứ tự lệnh news của bot, không theo version bot.
  - Tag:
    - `ns:<signalId>:entry`
    - `ns:<signalId>:e<n>:tp`
    - `ns:<signalId>:e<n>:sl` (kết thúc bằng `:sl` để engine nhận ra stop gốc)
    - `ns:<signalId>:hold`
    - `ns:<signalId>:close:<cmdSeq>`
    - `ns:<signalId>:stop`
    - `ns:<signalId>:opposite`
    - `ns:<signalId>:sl_rejected`
  - Lần gửi lại sau khi khớp một phần thêm `:<round>`.
  - `attempt` chỉ tăng khi lệnh bị từ chối rõ ràng (kể cả `NOT_PLACED`).
- **Vào lệnh:** limit IOC tại `newsEntryLimitPrice`. Không khớp gì thì ghi `ENTRY_NOT_FILLED`, story không bị khoá.
- **Lệnh vào kết thúc mà có khớp:**
  - SL là stop gốc SoDEX: reduce-only, đóng cả vị thế, giá vào ∓ `slMultiple` × biến động thường gặp.
  - TP là limit reduce-only GTC theo phần đã khớp, giá vào ± `tpMultiple` × biến động thường gặp.
  - Cả hai làm tròn tick về phía gần giá vào.
- **Fill muộn của lệnh vào:** đặt TP mới theo khối lượng mới (`e<n+1>`), SoDEX xác nhận rồi mới huỷ TP cũ.
- **OCO:** vị thế về 0 thì huỷ mọi lệnh còn lại.
- **Edit TP/SL:**
  - Đặt lệnh mới, chờ `orderAck` của mọi chân, rồi mới huỷ lệnh cũ.
  - Một chân bị từ chối: huỷ chân mới đã được nhận, giữ lệnh cũ, trả `rejected`.
  - Lệnh mới chưa có kết quả: lần sửa sau trả `EDIT_IN_PROGRESS`.
  - Giá sai phía: `INVALID_PRICE`.
- **Đóng** (max hold, Close now, Opposite news Close, Stop Close all, SL bị từ chối):
  - Gửi market IOC reduce-only, vị thế về 0 mới huỷ TP/SL.
  - Bị từ chối 3 lần thì thôi và bật Needs attention. TP/SL vẫn còn trên SoDEX.
  - Lệnh đóng đang chạy: không gửi lệnh đóng thứ hai (`CLOSE_IN_PROGRESS`).
- **SL bị từ chối sau khi lệnh vào đã khớp:** đóng bằng market, rồi pause `ORDER_REJECTED`.
- **TP bị từ chối hoặc mất:** không tự đặt lại. SL và max hold vẫn bảo vệ, bot bật Needs attention.
- **Pause:** không mở lệnh mới. TP/SL vẫn ở lại và max hold vẫn chạy.
- **Resume:** không vào bù tín hiệu đã lỡ.
- **Stop "Keep open trades":** engine không huỷ các lệnh mà `keepOnStop` trả về, và từ đó không áp max hold nữa.
- **Stop "Close all now":** đóng từng lệnh đang mở.
- **Sửa bot** (`applyVersion`): chỉ áp khi không còn lệnh nào.

**Tín hiệu từ scheduler (DEC-365):**
- Scheduler ghi `news_signals` khi `SIGNAL_NEWS_PUBLISH_ENABLED` bật, rồi phát chuông NATS `sr.signal.new`.
- Mọi câu chuyện qua Understand đều được phát, không lọc theo version; bot tự lọc theo thứ tự ở trên.
- `level` chỉ tính từ nguồn của các bài trong chu kỳ đó, không cộng nguồn của lần thử trước. Vì vậy level có thể chặt hơn level mà research version tính cho cùng câu chuyện.
- `typical_by_hold_hours` có khoá cho giờ giữ mặc định, cho research versions đang chạy và cho bot `news_signal` còn hoạt động.
- `article_id`, `first_published_at` và `collected_at` lấy từ bài đầu nhóm.
- `expires_at` = `decided_at` + 120 s. Thiếu báo giá thì để null.

Sự kiện riêng của chiến lược: `newsSignal`, `newsCommand`, `newsStop`, `paused`. Hành động riêng: `signalOutcome` (ghi `news_signal_deliveries`) và `commandResult` (ghi `news_signal_commands`). Engine nối các sự kiện và hành động này ở PR engine.

## S14. Hedge (`hedge`) · Perps · builder fee: leg SoDEX mọi lần khớp · **chỉ role team (DEC-433)**

Mở một Long và một Short cùng giá trị USDC, vào và ra theo từng phần, để tạo volume mà biến động giá phần lớn triệt tiêu. Mockup đã duyệt: `docs/mockups/hedge` (màn A–F). Thẻ ở Strategy Lab chỉ hiện cho role team. Build theo 3 giai đoạn (DEC-433): `one_exchange` SoDEX → `one_exchange` Ondo → `two_exchanges`.

| Nhóm | Field | Default | Quy tắc |
|---|---|---|---|
| Mode | `mode` | `one_exchange` | `one_exchange` / `two_exchanges` |
| Mode | `venue` | `sodex` | Chỉ `one_exchange`: `sodex` / `ondo` |
| Mode | `marketA`, `marketB` | — | `one_exchange`: hai market Perps khác nhau trên `venue`. `two_exchanges`: một market có trên cả 2 sàn (`marketA`), `marketB` bỏ trống |
| Mode | `sides` | `funding` | Chỉ `one_exchange`: `funding` / `random` / `fixed`. `two_exchanges`: luôn theo giá (Short sàn giá cao) |
| Size | `sizeUsdc` | — | > 0, giá trị mỗi leg |
| Size | `sliceUsdc` | — | > 0, ≤ `sizeUsdc`, ≥ min notional của cả 2 market / sàn |
| Size | `leverage` | 5 | 1 – max leverage nhỏ hơn của 2 leg; đặt cho cả 2 leg |
| Size | `fillRetries` | 3 | 1–10 |
| Size | `retryWaitSec` | 10 | 2–120 |
| Size | `maxGapPct` | 0.30 | Chỉ `two_exchanges`: 0.05–5 |
| Exits | `slPct`, `tpPct` | 3, 3 | > 0; đặt trên sổ lệnh từng leg, cập nhật theo tổng vị thế sau mỗi phần |
| Exits | `holdMinMin`, `holdMaxMin` | 5, 30 | 1–1440, min ≤ max; giữ ngẫu nhiên trong khoảng |
| Exits | `maxLossUsdc` | — | > 0; chạm thì đóng cả 2 leg và dừng |
| Exits | `targetVolumeUsdc` | trống | Tuỳ chọn; đạt thì dừng sau vòng hiện tại |
| Exits | `earlyCloseUsdc` | trống | Tuỳ chọn, > 0 (DEC-441): đang giữ ≥ 1 phút, giá 2 leg mới ≤ 5 s, mà hai leg cộng lại lãi ≥ mức này sau phí đã trả, funding và phí đóng taker ước tính thì đóng vòng sớm (market IOC reduce-only, chặn theo vị thế thật) rồi vòng mới |
| Exits | `marginGuardPct` | 40 | 5–90; một leg cách giá thanh lý dưới ngưỡng (theo % khoảng cách lúc vào) thì đóng cả 2 leg |

**Một vòng:** chọn chiều → vào từng phần (cả 2 leg khớp đủ mới sang phần sau; hết `fillRetries` thì huỷ lệnh chờ 2 leg và đóng phần đã khớp) → đặt / cập nhật SL + TP trên sàn → giữ ngẫu nhiên → đóng từng phần → vòng mới. SL / TP một leg khớp → đóng ngay leg kia, ghi Decisions. Lệnh `unknown` → đối soát trước khi gửi gì thêm. Hai leg lệch khối lượng ngoài một phần đang vào → pause, reason code `HEDGE_LEGS_MISMATCH` (outcome paused, label "Paused: legs don’t match.", DEC-437).

**Lệnh theo phần là post-only (DEC-445):** lệnh vào / ra theo phần là limit **GTX** ở phía của mình (mua ở bid, bán ở ask) trên cả SoDEX và Ondo (Ondo: `postOnly`, không kèm reduce-only theo DEC-430). Giá lấy theo đỉnh sổ WS mới nhất của leg (SoDEX `md.<market>.book`, Ondo `md:book`), engine đưa vào bot trước mỗi bước; sổ REST (cache tới 3 s) chỉ dùng khi không có sổ WS mới hơn. Sàn từ chối vì lệnh sẽ khớp ngay (`PostOnly` / `post_only_has_match`) là bình thường: không ghi "Order refused", không vào Recent errors, không pause; leg đó được đặt lại theo sổ mới ngay (tính một lần thử, lệnh còn nằm sổ của leg kia giữ nguyên). Hết `fillRetries` thì luật cũ: huỷ và đóng phần lệch. Lệnh đóng khẩn (SL / TP khớp, margin guard, max loss, đóng sớm, sửa vị thế ngược chiều, đóng phần lệch) vẫn là market IOC reduce-only.

**Giới hạn đã biết của giai đoạn 1 (#712):**
- `hedge` chưa nằm trong `BOT_STRATEGIES` nên team chưa đặt được builder fee riêng cho Hedge theo user × chiến lược (DEC-159); Hedge dùng mức mặc định 0.01%.
- API chặn tạo / Start bot Hedge khi market của leg đã có bot thật khác của account hoặc lệnh Signal Research đang mở (và ngược lại), nhưng không thấy được vị thế người dùng tự mở tay.

**Stop kèm đóng vị thế (DEC-436):** chỉ đóng vị thế **của bot**. Khối lượng đóng mỗi leg = sổ cái của leg (đã đối soát), vị thế thật trên sàn chỉ để chặn trên: cùng chiều → min(|sổ cái|, |thật|); thật ngược chiều hoặc bằng 0 → không đóng leg đó; sổ cái khác vị thế thật → ghi log và bật Needs attention. Không bao giờ đóng theo vị thế thật, kể cả khi không bot nào khác giữ market (sẽ đóng vị thế tay / Keep của người dùng). Sau lệnh đóng IOC, engine đọc lại vị thế (tính vào ngân sách đọc khẩn); leg chưa giảm đủ phần của bot, hoặc không đọc lại được, thì bật Needs attention.

**Trên Ondo (giai đoạn 2, DEC-438):** một account Ondo của team. SL và TP đều là lệnh stop của Ondo trên vị thế (TP chỉ dời giá sau mỗi phần, khớp là đóng cả leg); đòn bẩy cross (Ondo không có isolated); funding Ondo chưa có nên "Follow funding" chọn ngẫu nhiên ("funding not available, random"). Stop: huỷ hết lệnh trên cả hai market, quét lệnh mồ côi, chờ sổ cái đối soát xong rồi đóng theo DEC-436. Mỗi leg giữ market Ondo của nó (một bot team mỗi market, DEC-421).

**Gợi ý cặp (`one_exchange`):** xếp theo tương quan lợi nhuận nến 1h trong 30 ngày (đo từ dữ liệu sàn, ghi rõ là số quá khứ), kèm funding hiện tại; không dự báo.

**Trading Agent:** màn D (`two_exchanges`) và F (`one_exchange`) của mockup: số liệu volume / phí / PnL ròng / chi phí mỗi 1M volume đo thật, tiến độ phần, bảng leg đang mở (SL, TP, funding, khoảng cách thanh lý), bảng các vòng (chiều và lý do chọn chiều), nhật ký quyết định.

### S14.1 `two_exchanges`: bot gắn hai account (DEC-439, PM duyệt 2026-12-10, #716 H6)

> Thiết kế đã duyệt (PR #724). Câu trả lời Q1–Q7 ghi thẳng vào từng mục; Q2, Q5, Q7 do người dùng chốt. Migration và code theo các task H6a–H6f ở mục 9.

**Bài toán.** Mọi bot hiện có đúng một account: `bots.venue` (`sodex` / `ondo`) + đúng một trong `bots.sodex_account_id` / `bots.ondo_account_id` (CHECK `bots_venue_account_ck`, DEC-422). Engine dựa trên giả định này ở ba chỗ: (1) shard theo account (`shardOf(accountId)`, ARCHITECTURE 3.3: mỗi account một writer); (2) `Runner` có một `account` + một `gateway` chọn một lần ở `#gatewayFor`; (3) sổ cái Hedge theo market (`hedgeLegOf(state, market)`), mà `two_exchanges` thì hai leg **cùng** market. Bot `two_exchanges` cần cả hai account, hai gateway, và sổ cái theo leg.

#### 1. Schema

**Chốt: leg nằm trên bot (dùng lại hai cột account đã có), không thêm bảng nối.**

| | Bảng nối `bot_accounts(bot_id, leg, venue, sodex_account_id, ondo_account_id)` | **Leg trên bot (chốt)** |
|---|---|---|
| Thay đổi DB | Bảng mới + backfill một dòng cho mọi bot cũ (hoặc hai nguồn sự thật) | Không cột mới trên `bots`; nới CHECK + thêm giá trị `venue` |
| Truy vấn theo account (`eq(bots.ondo_account_id, x)`, xoá key, pause, notify, realtime) | Phải viết lại thành join | Tự khớp bot hai account, không sửa |
| Tổng quát | N account | Đúng một SoDEX + một Ondo |
| Rủi ro | Nhiều đường đọc phải đổi cùng lúc | Chỉ các đường lọc theo `venue` phải xem lại (mục 7) |

Hiện chỉ có một nhu cầu (SoDEX × Ondo, team-only). Khi có sàn thứ ba thì mới đáng làm bảng nối; lúc đó chuyển từ hai cột sang bảng là migration cộng thêm, không mất dữ liệu.

Cụ thể:

1. **`bots.venue` thêm giá trị `multi`** (chỉ ở `bots`; `sodex_accounts.venue` và `Venue` của account / gateway / dòng lệnh giữ `sodex` / `ondo`). Type riêng `BotVenue = Venue | "multi"` trong `packages/shared`, để mọi `switch` trên venue của bot phải xử lý `multi` (TypeScript báo thiếu nhánh), không âm thầm rơi vào nhánh SoDEX.
2. **CHECK `bots_venue_account_ck` thêm nhánh thứ ba:** `venue = 'multi' and sodex_account_id is not null and ondo_account_id is not null and strategy = 'hedge'`. Hai nhánh cũ giữ nguyên chữ, nên bot một account cũ không đổi gì (CHECK chỉ nới, validate ngay vì bảng `bots` nhỏ, như DEC-422).
3. **Ràng buộc ngoài CHECK (API kiểm khi tạo bot, invariant của scheduler kiểm lại):** hai account cùng `user_id` với bot; SoDEX account `connected` + `mainnet`, Ondo account `active` + `mainnet`; `bot_versions.config.mode = 'two_exchanges'` ⇔ `bots.venue = 'multi'`; SoDEX account đúng là account đã ghim với Ondo account (mục 2; bot `multi` chỉ dùng cặp đã ghim, Q3).
4. **`bots.market`** = market SoDEX của leg (để danh sách / tìm kiếm có một chuỗi); market Ondo nằm trong config. **`orders` không đổi:** mỗi dòng lệnh đã mang đúng một account (`orders_venue_account_ck`), lệnh leg SoDEX ghi `sodex_account_id`, lệnh leg Ondo ghi `ondo_account_id`; fill vẫn tách `fills` / `ondo_fills`, view `venue_fills` đọc cả hai.
5. **Config (zod, `hedgeConfigSchema`):** `two_exchanges` thêm `marketOndo` (symbol Ondo của cùng tài sản, vì symbol hai sàn khác nhau). `marketA` = symbol SoDEX. **Ghép tự động theo base asset (Q1):** chỉ tài sản niêm yết trên cả SoDEX và Ondo mới vào danh sách market của form; không có danh sách giữ tay. Hàm ghép thuần nằm ở `packages/shared` (base asset của symbol SoDEX ↔ base asset của symbol Ondo); không khớp đúng một market mỗi bên thì không ghép.
6. **State chiến lược:** leg định danh theo **sàn**, không theo market: `legMarkets` đổi thành `legs: { sodex: { market }, ondo: { market } }` cho `two_exchanges` (`one_exchange` giữ A / B). Engine ghép fill vào leg theo **account của dòng lệnh** (`accountOf(o)`), không theo `o.market`.

#### 2. Engine: shard, tick, chọn gateway

Vấn đề: engine chạy 3 replica, 64 shard. Account SoDEX và account Ondo của cùng bot băm vào hai shard khác nhau, có thể do hai worker giữ. Signer chỉ ký khi `epoch` đúng của shard gửi lên, và WS private Ondo + dead man's switch chạy ở worker giữ shard của account Ondo.

- **S1. Worker phải giữ cả hai shard:** runner nạp bot chỉ khi worker giữ shard của cả hai account; lease manager thêm "ái lực" để kéo shard thứ hai về. Không đổi gì cho account cũ, nhưng lease manager phức tạp hơn, phân bổ shard lệch, và bot có thể đứng chờ khi hai shard ở hai worker.
- **S2 (chốt, Q2). Ghim shard của account Ondo vào một account SoDEX cùng user:** thêm cột `ondo_accounts.shard_sodex_account_id uuid null` (FK `sodex_accounts`). Khoá shard của account Ondo = `shard_sodex_account_id ?? id`. Account Ondo đã ghim luôn ở cùng shard với account SoDEX đó, nên một worker là writer duy nhất của cả hai: bot `two_exchanges`, mọi bot Ondo của account đó, WS private, dead man's switch đều chạy ở đó; fencing từng lệnh vẫn theo shard của account của lệnh (bằng nhau). Hàm khoá shard (`shardKeyOf`) dùng chung ở engine (snapshot, `accountOf` → shard, `fenceOfAccount`) và signer không đổi (signer chỉ kiểm `epoch` của shard). Bot `two_exchanges` chỉ được tạo với đúng cặp đã ghim.
  - Ghim khi nào: khi team dán key Ondo (DEC-426: key mới là dòng mới, nên dòng mới sinh ra đã ở đúng shard, không phải "dời" writer). Với dòng `ondo_accounts` đang `active`: backfill trong migration **chỉ khi** user có đúng một SoDEX account `connected` mainnet, và phải deploy theo thứ tự dừng hết engine → migrate → chạy engine (không rolling), để không có lúc hai worker cùng ghi account Ondo. User có nhiều SoDEX account thì không backfill; muốn dùng `two_exchanges` thì dán lại key (bot Ondo cũ không resume được, DEC-426). Người dùng chấp nhận một lần deploy đặc biệt: dừng hết engine → migrate → chạy engine; các bước ghi ở `docs/DEPLOY.md` trong H6b.
- **Tick:** bot `multi` được nạp vào snapshot của shard chung (`shardOfAccount.get(sodexAccountId)`), chỉ khi **cả hai** account đã nạp (SoDEX `connected` có key active, Ondo `active` và `ONDO_ENABLED` bật). Thiếu một bên thì bot đang chạy đi vào nhánh "orphan" như bot Ondo hiện nay (pause `API_KEY_DELETED`, không đứng mãi ở `starting`); `pauseOndoBots` và đường xoá / disconnect SoDEX phải tính cả bot `multi` (mục 7).
- **Gateway:** `Runner` thêm `legs: Record<"sodex" | "ondo", { account: VenueAccountRef; gateway: Gateway<VenueAccountRef> }>` cho bot `multi`, chọn một lần ở `#gatewayFor` (HttpGateway cho SoDEX, OndoGateway cho Ondo). Mỗi action của chiến lược mang `leg`; engine gửi qua gateway của leg đó, ghi dòng `orders` với account của leg. `runner.account` / `runner.gateway` giữ cho bot một account; bot `multi` dùng `legs`. Đòn bẩy (`leverageDone`) đặt theo từng leg (khoá `venue:market:leverage:mode`).
- **Giá:** chiến lược nhận giá giữa / book của cả hai sàn trong cùng bước (SoDEX qua NATS, Ondo qua `pollOndoMarkets`), kèm `at` của từng giá. Chọn chiều mỗi vòng: Short sàn có mid cao hơn. `maxGapPct`: |mid SoDEX − mid Ondo| / mid nhỏ hơn > `maxGapPct` thì không vào phần mới, Decisions "Waiting: prices too far apart." (màn E), bot vẫn `running`. Giá một sàn cũ hơn 5 s ("Prices updated in the last 5 s", màn B) thì cũng chờ như vậy.
- **Đọc vị thế:** mỗi leg đọc từ sàn của nó (SoDEX account state / Ondo `GET /v1/perps/positions`), hai lần đọc trong cùng cửa sổ `HEDGE_SYNC_SKEW_MS` mới được so leg với nhau (`HEDGE_LEGS_MISMATCH` như DEC-437).

#### 3. Stop (DEC-436, từng leg trên sàn của leg)

Giữ nguyên DEC-436 / DEC-435, chạy riêng cho từng leg:

1. Sổ sạch trước: không còn dòng `orders` open / partially_filled của bot ở **cả hai** account; đọc lệnh mở thật ở từng sàn (SoDEX `openOrdersOf`, Ondo đọc lệnh mở theo market như phần quét lệnh mồ côi của DEC-432) và huỷ lệnh còn mang tiền tố clOrdID của bot như DEC-435 mục 1.
2. Khối lượng đóng mỗi leg = sổ cái đã đối soát của leg; vị thế thật **đọc ở sàn của leg** chỉ để chặn trên: cùng chiều → min(|sổ cái|, |thật|); ngược chiều hoặc 0 → không đóng leg đó; sổ cái ≠ thật → log + Needs attention + Decisions "Position differs from {venue}". **Không** dùng nhánh "Stop Ondo đóng theo vị thế thật" của DEC-432 mục 3 cho leg Ondo của bot `multi` (account Ondo có thể có bot Ondo khác hoặc vị thế tay trên market khác; DEC-436 thắng vì mới hơn và riêng cho Hedge).
3. Hai lần đọc (một mỗi sàn) tính vào ngân sách đọc khẩn: SoDEX vào `URGENT_LOOKUP_BUDGET`; Ondo dùng ngân sách đọc của OndoGateway. Một sàn đọc lỗi / hết ngân sách → **cả bot** giữ `stopping`, không đóng leg nào (không đóng một leg rồi bỏ leg kia trần trụi vì đọc lỗi).
4. Gửi IOC reduce-only cho từng leg cần đóng, rồi đọc lại từng sàn; leg chưa giảm đủ phần của bot hoặc không đọc lại được → Needs attention + "Couldn't close your position" + `close_failed`.
5. Mốc bỏ cuộc `STOP_GIVE_UP_MS` tính chung cho bot.

#### 4. Một sàn không phản hồi khi đang có vị thế

- **Phát hiện** (ngữ nghĩa chính xác: DEC-440)**:** một sàn "không phản hồi" khi trong 30 s liên tục (màn E: "didn't answer for 30 s") không có lần gọi REST nào thành công tới sàn đó cho account của bot, **hoặc** giá của sàn đó cũ hơn 30 s, **hoặc** (Ondo) WS private mất login. Lỗi do giới hạn tốc độ của chính DeskLabs (`RATE_LIMITED`, Redis bucket) không tính là sàn không phản hồi (Q4, PM chốt).
- **Hành vi (DEC-444, thay pause cứng):** bot vẫn `running`, vào trạng thái chờ `venueWaiting`: không vào phần / vòng mới, giữ SL / TP trên sổ của cả hai sàn, huỷ lệnh chờ của phần dở ở sàn còn sống. Decisions và màn D / E: "Waiting: {venue} is not responding." Sàn ổn lại liên tục 30 s (REST thành công, giá hai sàn ≤ 5 s, WS Ondo login lại nếu là WS) và vị thế thật khớp sổ cái thì tự chạy tiếp ("{venue} is back. Continuing."); hết giờ giữ trong lúc chờ thì đóng vòng ngay. Chờ quá 15 phút mới pause `HEDGE_VENUE_DOWN` (mục 6) + Needs attention. Lệnh có kết quả không rõ ở sàn chết → `unknown`, đối soát khi sàn sống lại (quy tắc 7), không gửi lại gì.
- **Không bao giờ tự đóng leg ở sàn còn sống (Q5, người dùng chốt)** để "cân" leg kia: đóng một phía khi không thấy phía kia là đánh cược mù. Ngoại lệ: SL / TP của leg sống khớp → chiến lược muốn đóng leg kia nhưng sàn chết → thử đóng lại mỗi 5 s, bật Needs attention ngay (DEC-444 mục 4).
- **Resume** (chỉ sau khi đã pause vì chờ quá 15 phút): bằng tay (màn E: "The bot resumes when you press Resume"); API chặn Resume khi engine vẫn thấy sàn không phản hồi. Resume chạy kiểm `HEDGE_LEGS_MISMATCH` trước khi vào phần mới.
- **Stop khi một sàn chết:** theo mục 3: giữ `stopping` (không đóng mù), tới mốc bỏ cuộc thì kết thúc với Needs attention, vị thế còn mở.
- **Ký quỹ thấp / max loss khi một sàn chết:** không tính được PnL ròng của cả hai leg → hiện "Not available" (quy tắc 8); `marginGuardPct` vẫn chạy cho leg đọc được, nhưng hành động đóng cả hai leg gặp sàn chết thì như Stop (giữ, Needs attention).

#### 5. Builder fee và giới hạn team

- **Builder fee chỉ ở leg SoDEX** (DEC-421 mục 5, DEC-433): lệnh leg SoDEX gắn builder fee như bot SoDEX (mặc định 0.01%; Hedge chưa nằm trong `BOT_STRATEGIES` nên chưa đặt riêng theo user × chiến lược, như giới hạn của #712). Lệnh leg Ondo không có builder code; doanh thu builder SoDEX chỉ cộng `fills` nên không bao giờ lẫn số Ondo.
- **Revoke builder fee SoDEX → pause cả bot `multi`** với `BUILDER_FEE_REVOKED` (quy tắc 5; Q7, người dùng chốt): bot không thể chạy chỉ một leg. Đây là khác biệt với bot Ondo thuần (DEC-421: revoke không dừng bot Ondo). Lệnh đang mở ở cả hai sàn giữ nguyên.
- **Team-only:** tạo / Start bot `two_exchanges` cần role `team` + `HEDGE_ENABLED` + `ONDO_ENABLED` (api và engine). Engine không nạp bot `multi` khi `ONDO_ENABLED` tắt; bot đang chạy lúc tắt công tắc thì pause như bot Ondo khi account không nạp được.
- **Một bot team mỗi market Ondo (DEC-421 mục 4):** leg Ondo của bot `multi` tính vào luật này (`ONDO_MARKET_TAKEN`), và kiểm xung đột market SoDEX của leg SoDEX như #712.
- **Before it starts (màn B):** SoDEX API key active; key Ondo active (`••` + 4 ký tự); số dư Perps SoDEX và số dư Ondo đủ cho `sizeUsdc` ở `leverage` cộng phí (từng sàn); slice ≥ min order của cả hai sàn; giá hai sàn cập nhật trong 5 s. DeskLabs không chuyển tiền giữa hai sàn (quy tắc 1).

#### 6. Reason code

| Mã | Kết quả | Phạm vi | Resume |
|---|---|---|---|
| `HEDGE_VENUE_DOWN` (mới) | paused | một bot | Bằng tay, khi engine thấy cả hai sàn phản hồi lại. Label "Paused: one exchange is not responding." (màn E, `_pendingReview`) |

- **Lệch giá quá `maxGapPct`: không có reason code.** Bot vẫn `running`, chỉ chờ trước phần sau (màn E "Waiting: prices too far apart."), ghi Decisions một lần mỗi đợt chờ. Chờ bao lâu cũng không pause (Q6).
- Ký quỹ thấp giữ như H1: đóng cả hai leg rồi pause `INSUFFICIENT_BALANCE`; câu "Add funds on {venue}" lấy tên sàn **của leg** chạm ngưỡng (hiện `venueName(ctx)` là một sàn).
- `HEDGE_LEGS_MISMATCH`, `BOT_MAX_LOSS`, `STOP_LOSS` giữ như H1 / H2.

#### 7. Các đường giả định một account mỗi bot

Nguyên tắc như DEC-424: mỗi đường hoặc hiểu `multi`, hoặc lọc có chủ đích. Đường lọc theo cột account (`eq(bots.ondo_account_id, …)`) tự khớp bot `multi`; đường lọc theo `bots.venue` thì phải xem lại. Danh sách cần rà khi code (grep `bots.venue`, `Venue.ondo`, `sodexAccountId ?? ondoAccountId`):

| Đường | Cách xử lý bot `multi` |
|---|---|
| `pauseOndoBots` (xoá key Ondo, lọc `venue = 'ondo'`) | Thêm `multi`: pause `API_KEY_DELETED` |
| Disconnect / đổi key SoDEX, `BUILDER_FEE_REVOKED` | Đã khớp qua `sodex_account_id`; kiểm test có bot `multi` |
| Engine snapshot (`botAccountIn`, `ondoOrphans`) | Nạp khi đủ hai account; thiếu một → orphan |
| Danh sách bot, trang bot, nhãn sàn | Hiện cả hai nhãn "SoDEX" + "Ondo Perps" (màn D); `venue` trong API trả `multi` |
| Trading Agent (fill, volume, phí, PnL) | Đọc `venue_fills` (đã có cả hai bảng); phí "both exchanges" như màn D |
| Archive | Chặn archive khi còn lệnh / vị thế ở **bất kỳ** sàn nào |
| MCP (team + người dùng), AI Analyst, Telegram `/status` | Bot của chính chủ; trả `venue: "multi"` + hai account; MCP người dùng không thấy (team-only) |
| `jobs.notify`, realtime | Gửi theo `sodex_account_id` (chủ tìm qua `sodex_accounts`); realtime đã subscribe cả hai subject của user |
| Builder revenue, fee tier, invariants, leaderboard, Platform Stats, số công khai | Lọc như bot Ondo (DEC-424 mục 2–3): không cộng bot `multi` vào số liệu SoDEX-only; phần leg SoDEX vẫn nằm trong `fills` nên builder revenue đúng tự nhiên |
| Rủi ro theo account (`risk_limits`, DEC-422 mục 3) | Bỏ qua bot `multi` như bot Ondo, **cả leg SoDEX** (engine `#perTradeBlocked`, API Start checks): giới hạn mức bot (`maxLossUsdc`, margin guard, SL / TP) đã bao cả hai leg, còn giới hạn theo account SoDEX chỉ thấy một nửa cặp nên chặn nhầm một leg và để lệch vị thế. Bot SoDEX khác trên cùng account vẫn theo `risk_limits` |
| Analytics team, export ZIP của bot | Theo `venue_fills`, cột `venue` cho từng dòng |

#### 8. Migration và rollback

Một migration, chỉ cộng thêm:
1. `ALTER TABLE bots DROP CONSTRAINT bots_venue_account_ck; ADD CONSTRAINT … (3 nhánh)`; cột `bots.venue` là `text` (enum chỉ ở type drizzle, không có CHECK riêng trong DB), nên thêm `multi` chỉ là đổi type + CHECK `bots_venue_account_ck`.
2. (Nếu chọn S2) `ALTER TABLE ondo_accounts ADD COLUMN shard_sodex_account_id uuid REFERENCES sodex_accounts(id)`; backfill có điều kiện như mục 2; deploy: dừng engine → migrate → chạy engine (ghi vào `docs/DEPLOY.md`).
3. Không đụng `orders`, `fills`, `ondo_fills` (bảng nóng).

**Rollback:** bot `multi` chỉ có khi `HEDGE_ENABLED` + `ONDO_ENABLED` bật và chỉ team. Rollback code: trước hết Stop + archive mọi bot `multi` (hoặc `UPDATE … state = 'paused'`), rồi mới quay image cũ: code cũ không biết `multi`, CHECK mới vẫn cho dòng cũ, engine cũ bỏ qua bot `venue = 'multi'` vì không khớp nhánh nào. Rollback DB (khôi phục CHECK cũ) chỉ được khi không còn dòng `venue = 'multi'`. Cột `shard_sodex_account_id` để lại vô hại với code cũ (code cũ băm theo `id`): **nhưng** quay lại code cũ là dời writer của account Ondo đã ghim, nên rollback cũng phải dừng hết engine trước khi chạy image cũ.

#### 9. Chia task H6

| Task | Nội dung | Phụ thuộc |
|---|---|---|
| H6a | `packages/shared` + `packages/strategies`: `BotVenue`, `marketOndo`, state theo leg sàn, logic thuần `two_exchanges` (chọn chiều theo giá, `maxGapPct`, giá cũ, venue down → `HEDGE_VENUE_DOWN`), reason code mới, test | PM duyệt bản này |
| H6b | Migration (mục 8) + `schema.ts` + `docs/DOMAIN.md` 7.2 / 7.5 + DEC | H6a (enum), PM duyệt |
| H6c | Engine: shard key (S2), runner `legs` + chọn gateway theo leg, ghép fill theo account, đọc vị thế hai sàn, Stop từng leg (mục 3), phát hiện sàn không phản hồi | H6b, H5 #715 merge (OndoGateway cho Hedge) |
| H6d | API: tạo / sửa / Start bot `two_exchanges` (gating, ghim cặp account, Before it starts hai sàn, khoá `marketOndo`), các đường ở mục 7 | H6b |
| H6e | Web: màn B (form Two exchanges) và D (Trading Agent hai leg), trạng thái E; i18n `_pendingReview` | H6d, H4 #723 |
| H6f | Rà các đường dùng chung (mục 7) + e2e với SoDEX / Ondo mock: venue down giữa vị thế, Stop với vị thế tay ở account Ondo, revoke builder fee | H6c, H6d |

#### Câu trả lời đã chốt (2026-12-10)

- **Q1.** Ghép market tự động theo base asset; chỉ tài sản có trên cả hai sàn; không danh sách tay (PM).
- **Q2.** S2: ghim shard account Ondo vào một account SoDEX; một lần deploy dừng hết engine → migrate → chạy engine (người dùng).
- **Q3.** Bot `multi` chỉ dùng đúng cặp account đã ghim (PM).
- **Q4.** "Không phản hồi" = 30 s không có lần gọi REST thành công, HOẶC giá cũ hơn 30 s, HOẶC WS private Ondo mất login; `RATE_LIMITED` của chính DeskLabs không tính (PM).
- **Q5.** Pause `HEDGE_VENUE_DOWN`, giữ SL / TP ở cả hai sàn, bật Needs attention; không bao giờ tự đóng leg ở sàn còn sống (người dùng).
- **Q6.** Lệch giá quá `maxGapPct` kéo dài: chỉ chờ, không pause (PM).
- **Q7.** Revoke builder fee SoDEX pause cả bot `multi` (`BUILDER_FEE_REVOKED`), lệnh đang mở giữ nguyên (người dùng).

## S15. Pool Bot (`pool_maker`) · Perps · chỉ Ondo Perps · **chỉ role team (DEC-446)**

Treo lệnh post-only (GTX) nhiều bậc gần giá giữa sổ Ondo để nhận Liquidity Pool hằng tuần của Ondo: lệnh trong 0–5 bps nhận 85% pool, 6–10 bps 10%, 11–25 bps 5%; bid và ask tính riêng. Lệnh bị khớp là chi phí, không phải mục tiêu. Thiết kế đã duyệt 2026-12-12 (prototype dựng trong app thật). Schema `poolMakerConfigSchema` ở `@drift/shared` (`packages/shared/src/pool-maker.ts`), logic thuần ở `packages/strategies/src/pool-maker/`. Không có backtest. Build theo #756: P1 schema + strategy (#757), P2 engine + API (#758), P3 web (#759).

| Nhóm | Field | Default | Quy tắc | Câu lỗi |
|---|---|---|---|---|
| Market | `market` | — | Market Ondo Perps; một bot team mỗi market, tính chung mọi loại bot | Required. |
| Levels | `levels[]` | — | 1–3 bậc | 3 levels max |
| Levels | `levels[].bps` (Mid ± bps) | — | (0, 25], khoảng cách tâm của bậc tới giá giữa | Mid ± bps must be above 0 and at most 25 to be in the pool. |
| Levels | `levels[].bidUsd`, `levels[].askUsd` | — | > 0, USD treo mỗi phía, chia đều cho `orders` lệnh | Must be above 0. |
| Levels | `levels[].orders` | 1 | 1–5, rải đều từ bps − 1 tới bps + 1 (1 lệnh = đúng bps); mọi lệnh con trong band của bậc sau làm tròn | Orders must be a whole number from 1 to 5. / Order {k} would sit at {bps} bps, outside {band}. Move Mid ± bps or use fewer orders. |
| Levels | (tổng) | — | ≤ 10 lệnh mỗi phía, tính chung mọi bậc | {n} orders per side. The most is 10: lower Orders on a level. |
| Levels | (theo market) | — | Mỗi lệnh con đạt mức tối thiểu của Ondo sau làm tròn khối lượng (`poolMarketIssues`) | Each order is below the Ondo Perps minimum. Raise the size or use fewer orders. (chờ PM duyệt) |
| Levels | `levels[].refillsPerHour` | trống | Tuỳ chọn, 1–1000; trống = không giới hạn | Allowed 1–1000. |
| Risk | `maxInventoryUsd` | — | > 0, \|vị thế\| × giá giữa, chung mọi bậc | Must be above 0. |
| Risk | `leverage` | 5 | 1–20× (API kiểm thêm đòn bẩy tối đa của market) | Allowed 1–20×. |
| Risk | `costBudget` | — | > 0; phí + lỗ đã chốt + lỗ chưa chốt; 80% cảnh báo, 100% dừng | Must be above 0. |
| Risk | `inventoryLossStop` | trống | Tuỳ chọn, < `costBudget` | Must be below the budget. |
| Risk | `pullOnFastMoves` | bật | Giá chạy ≥ max(3 tick, 2 bps) trong 6 s → rút lệnh mở, giữ lệnh đóng, treo lại sau 15 s yên | — |
| Adv | `repriceBps` | 1 | (0, 5]; trễ khi giữ lệnh trong band | Allowed above 0 and up to 5 bps. |
| Adv | `refreshSeconds` | 3 | 2–60 s | Allowed 2–60 s. |
| Adv | `onStop` | `close_inventory` | Đóng vị thế (market IOC reduce-only) / giữ vị thế | — |

**Band:** theo bps từ giá giữa, biên liên tục: b1 = [0, 5], b2 = (5, 10], b3 = (10, 25]. Band của bậc lấy theo `bps` của bậc.

**Giá lệnh con:** giá giữa = (bid + ask) / 2 của sổ Ondo còn mới (≤ 2 s). Giá = giá giữa × (1 ∓ bps / 10 000), làm tròn theo tick ra xa giá giữa (mua xuống, bán lên), luôn cách giá giữa ít nhất một tick. Lúc chạy, lệnh con vượt band sau làm tròn thì lùi một tick về phía giá giữa; vẫn ngoài band thì bỏ (form / API đã chặn cấu hình như vậy). Khối lượng = USD của phía ÷ `orders` ÷ giá, làm tròn xuống theo bước size.

**Giữ trong band:** lệnh đang nằm được giữ nguyên khi vẫn ở đúng phía giá giữa, trong band của bậc và lệch giá đích không quá `repriceBps`. Còn lại thì sửa giá bằng `amend` (Ondo, lệch ≤ `amendMaxBp`, lệnh chưa khớp), không được thì huỷ rồi đặt lại. Ô (phía × bậc × thứ tự) còn lệnh đang huỷ thì chờ sàn xác nhận mới đặt. Kết quả `amend` khác `ok` thì huỷ, báo giá lại sau xác nhận (DEC-423). Sổ cũ: không đặt lệnh mới, lệnh đang nằm giữ nguyên.

**Refills / hour:** mỗi lệnh con bị khớp lần đầu là một refill của bậc, đếm trong cửa sổ trượt một giờ. Đủ trần: huỷ mọi lệnh của bậc (cả hai phía), bậc nghỉ tới khi lần khớp cũ nhất ra khỏi cửa sổ, bậc khác vẫn treo.

**Max inventory:** mỗi phía chỉ treo phần còn chỗ (vị thế xấu nhất nếu mọi lệnh phía đó cùng khớp ≤ trần), ưu tiên L1 rồi lệnh con gần giá giữa. Chạm trần: phía làm tăng vị thế ngừng mở; bot đặt lệnh đóng post-only GTX ở khoảng cách L1 (gửi `reduceOnly`; trên Ondo OndoGateway bỏ reduce-only của lệnh GTX theo DEC-430 và engine đọc vị thế thật trước khi gửi như DEC-443, bật ở P2). Lệnh đóng giữ tới khi vị thế phẳng.

**Decisions:**

| Decision | Why (mẫu) |
|---|---|
| Rest levels | Mid 1000.00. L1: 3 orders at 2 / 3 / 4 bps, L2: 1 order at 8 bps, both sides. L3 paused. |
| Requote (tối đa mỗi phút) | Mid moved 2 bps. Levels moved to stay at 3 / 8 bps. |
| L3 paused | L3 paused: 5 refills in the last hour. Resumes 10:42 UTC. |
| L3 resumed | L3 had fewer than 5 refills in the last hour. |
| Pull quotes | Price moved 5 bps in 6 s. All levels cancelled; quoting again after 15 s of calm. |
| Quoting again after a fast move | Price stayed calm for 15 s. |
| Reduce inventory | Long 0.4 TEST reached the max inventory of 400 USD. Bids stopped; closing post-only at L1 (3 bps). |
| Inventory under the max | Position is under 400 USD. Quoting both sides again. |
| Waiting | Waiting for a fresh Ondo Perps price before placing a post-only order. |
| Cost at 80% of budget | 80 of 100 used. |
| Pool Bot stopped | Cost 100 reached the budget of 100. / Inventory loss reached 50. |

Số trong bảng là ví dụ, không phải số thật của sàn. "L{n} resumed", "Inventory under the max" và câu lỗi mức tối thiểu là câu mới, chờ PM duyệt.

**Vốn cần (`requirementOf`):** `maxInventoryUsd / leverage`. Lệnh treo có giữ margin trên Ondo không là câu hỏi [confirm] (OPEN_QUESTIONS 22). Trong lúc chờ, engine kiểm bảo thủ trước mỗi lần gửi lệnh mở: max(USD lệnh mở phía mua, phía bán) ÷ `leverage` ≤ margin khả dụng Ondo; không vừa thì bỏ lệnh xa nhất trước, Decisions "Margin too low" (DEC-447).

**API (P2, DEC-447):** tạo / sửa kiểm `poolMarketIssues` theo tick và giá giữa thật của Ondo; `GET /api/v1/team/venues/ondo/markets/:market/orderbook` (sổ 20 mức) và `GET /api/v1/bots/:id/pool` (bậc × phía, lệnh con, In band 24 h, refills, phần của sổ). Hình dạng ở `packages/shared/src/api/pool.ts`.

**[confirm] với Ondo (chưa chặn MVP):** pool có chia đôi theo phía không; 85/10/5 kết hợp với `e^(−k·d)` thế nào; lệnh treo có giữ margin không; giờ chốt tuần.
