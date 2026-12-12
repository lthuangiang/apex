# DRIFT — Màn hình, route và toàn vẹn dữ liệu

> Một phần của bộ tài liệu DRIFT. Đọc `CLAUDE.md` ở gốc repo trước. Số mục giữ nguyên như bản gốc để các tham chiếu "mục X" vẫn đúng (xem bảng mục lục trong `CLAUDE.md`).

## 8. Màn hình và route

Desktop và mobile dùng **cùng một route**, layout responsive. Artboard mobile là layout khi màn hình < 768px.

| Route | Artboard desktop | Artboard mobile |
|---|---|---|
| `/signup` | Onboarding 1 · Create account | Mobile · Onboarding 1 |
| `/onboarding/connect` | Onboarding 2 · Connect SoDEX | Mobile · Onboarding 2 |
| `/onboarding/import` | Onboarding 3 · Import history | Mobile · Onboarding 3 |
| `/onboarding/analysis` | Onboarding 4 · Account analysis | Mobile · Onboarding 4 |
| `/onboarding/goals` | Onboarding 5 · Your goals | Mobile · Onboarding 5 |
| `/onboarding/plan` | Onboarding 6 · Strategy plan | Mobile · Onboarding 6 |
| `/onboarding/alerts?next=` | Bước tuỳ chọn "Get alerts on Telegram" (DEC-202; dùng lại thẻ Telegram của NT-Settings / NT-Connect) | cùng bố cục, không đánh số |
| `/` (chưa đăng nhập) | Landing · Public (trang fluid, DEC-69) | cùng artboard, responsive |
| `/risk-disclosure` | Public · Risk Disclosure (mở cho mọi người, DEC-69) | cùng artboard, responsive |
| `/` (đã đăng nhập) | Desktop · Overview | Mobile · Home |
| `/portfolio` | Desktop · Portfolio | Mobile · Portfolio |
| `/orders` | Desktop · Execution & Orders | Mobile · Orders |
| `/risk` | Desktop · Risk Center | Mobile · Risk Center |
| `/analyst` | Desktop · AI Analyst | Mobile · AI Analyst |
| `/agent/:botId` | Desktop · Trading Agent | Mobile · Trading Agent |
| `/bots` | Strategy Lab · My bots & catalog | Mobile · Strategy Lab |
| `/bots/new/:strategy` | Create · <Strategy> (8 artboard) | Mobile · Create <Strategy> (8 artboard) |
| `/bots/new/volume_maker` | Create · Market Making; dưới Contract có "Suggested for market making" (khoảng chi phí) + "Compare all markets" (ẩn market thưa mặc định, DEC-228, VOLUME_MAKER 17.7); "Where to quote" khác 0 thì chỉ phí, gợi ý và bảng xếp theo sức chứa, bảng bỏ hai cột ước tính (DEC-396, docs/mockups/mm-est-cpm); câu chữ field, section "When to stop" và khối "How your losses are capped" theo thiết kế "MM form explained" (DEC-262, STRATEGIES.md S9) | sheet bám đáy, bảng cuộn ngang |
| `/bots/new/pool_maker` | Create · Pool Bot (`docs/mockups/pool-bot`, DEC-446, P3 #759): chỉ role team khi `features.poolTeam` (người khác thấy Not found, như Hedge); thẻ riêng ở Strategy Lab. Exchange khoá Ondo Perps, Contract `OndoMarketPicker`, khối Levels (quy tắc và câu lỗi từ `@drift/shared` `pool-maker.ts`), "Where your levels sit" (sổ Ondo + lệnh con sắp đặt, `QuoteLadder` dùng chung với Live quotes). Sửa bot (`/bots/:botId/edit`) dùng cùng khối Levels, giữ `repriceBps` đã lưu | cùng bản phác, bản 390 |
| `/bots/:botId/edit` | Strategy Lab · Edit running bot | Mobile · Edit bot |
| `/settings` | Desktop · Settings | Mobile · Settings |
| `/admin/builder-revenue` | Desktop · Builder Revenue (chỉ đội DRIFT) | Mobile · Builder Revenue |
| `/admin/users` | Chưa có artboard (DEC-64, chỉ role `team`, chỉ đọc) | Chưa có artboard |
| `/admin/signal-analysis` | Signal Analysis (`docs/mockups/signal-analysis`, tab All / Volume Builder / Market Making; chỉ role `team`, chỉ đọc, DEC-318) | bảng cuộn ngang, nút cao 44 px |
| `/rewards?tab=sopoints\|boxes` | Rewards (`docs/mockups/rewards`, màn 08–18; DEC-397). #548: trang, trạng thái chưa ký (khối mời ký + "This sign-in", dữ liệu công khai `week/info`, `volume-weights`, `lottery/feed`), tab SoPoints, các trạng thái hết hạn / tải / rỗng / lỗi mạng / 429 / lỗi nghiệp vụ / sai ví. #550: tab Blind Boxes chỉ đọc (`?tab=boxes`): dải ready to claim (chỉ số), tab con Backpack · History · Weekly draw · Live feed (bản phác 10–14); #551: popup Claim / Open / Merge (bản phác 07, 15–18; bottom sheet ở mobile): xác nhận → ví ký EIP-712 (open / merge) → xử lý theo `job/{id}` → kết quả → lỗi; nút Claim trên thẻ Overview, "View" / "See results" mở lại đúng bước. Công tắc tắt: role team vẫn thấy Rewards. #556: popup box mới nhận / vé trúng (`docs/mockups/rewards/received/`) ở Overview và `/rewards`, mốc "đã xem" theo ví ở localStorage. #584 (DEC-401): token đăng nhập rewards ở localStorage theo ví tới khi `exp` hết hạn (không còn theo tab); quá hạn, 401, đổi ví, "Sign out of rewards", đăng xuất DeskLabs thì xoá; tab khác ký / sign out thì tab này cập nhật theo sự kiện `storage`. Sau công tắc toàn hệ thống `REWARDS_ENABLED` (`/api/v1/features` → `sodexRewards`); tắt = route Not found, sidebar và Overview như cũ | cùng bộ bản phác, bản 390 |
| `/admin/rewards-debug` | Chẩn đoán SoDEX rewards (#547, DEC-397): chỉ role `team` (người khác Not found), không có mục sidebar; chạy cả khi `REWARDS_ENABLED` tắt. Đăng nhập ví (master wallet), đọc các endpoint ĐỌC của Rewards API, hiện tên trường · kiểu · giá trị mẫu (trường ví / chữ ký / nonce / token chỉ hiện kiểu), tên claim JWT (giá trị chỉ với `exp` / `iat` / `nbf`); không bao giờ hiện token. Không có thao tác ghi | bảng cuộn ngang |

**Điều hướng:**
- Sidebar desktop: Overview, Portfolio, Trading Agent, Strategy Lab, Execution & Orders, Risk Center, AI Analyst | Builder Revenue (chỉ đội DRIFT), Settings.
- Bottom nav mobile: Home, Portfolio, Agent (ở giữa), Strategy, More (gồm Settings và link tới Orders, Risk, AI Analyst).
- **SoDEX rewards (DEC-397, khi `REWARDS_ENABLED` bật, #548–#551):** Rewards ở vị trí 2 có chip New, Trading Agent vẫn vị trí 3 (DEC-108), Portfolio xuống nhóm dưới ngay trên Settings; mobile: thanh dưới giữ nguyên (DEC-208), Rewards đứng đầu More. Overview phương án B: thẻ SoDEX rewards thay thẻ Trading Agent (cùng vị trí, cùng độ rộng; hero giữ nguyên). #549: thẻ có trạng thái chưa ký / đã ký / job / hết hạn / lỗi / 429 / tải; số box chờ claim chỉ hiện số (nút Claim ở #551); "View" của dòng job dẫn tới `/rewards?tab=boxes`. Tắt thì sidebar, More và Overview như hiện tại.
- Mục "Trading Agent" trên sidebar mở bot đang chạy gần nhất. Nếu người dùng có nhiều bot thì có thanh chọn bot ở đầu trang.

**Không có wizard nhiều bước.** Nút "New bot" mở tab catalog của `/bots`. Mỗi thẻ trong catalog dẫn tới `/bots/new/:strategy`.

### 8.1 Onboarding
- Bước 2 bắt buộc dùng master wallet. Hiện đúng các field typed-data mà ví sẽ hiển thị, tô nổi `builderID` và `maxFeeRate`.
- Các trạng thái của bước 2: start → wallet connected → review → signing (ví đang mở) → creating (đang đăng ký và đọc lại) → done | rejected (người dùng huỷ, không có gì thay đổi) | error (kèm lý do từ SoDEX).
- Bước 3 import balances, transfers, fills, funding. Hiện tiến độ từng mục. Không lấp chỗ trống; giai đoạn nào thiếu thì hiện là thiếu.
- Bước 4 hiển thị các số sau:
  - lãi gộp đã chốt (gross realized PnL), phí, funding ròng;
  - lãi ròng = lãi gộp − phí − funding;
  - win rate tính trên các vị thế đã đóng;
  - drawdown;
  - kết quả theo market và theo thời gian giữ lệnh.
  Không tính PnL chưa chốt và phải ghi rõ điều đó.
- Bước 6 lấy kết quả từ engine đề xuất (mục 10). Mỗi đề xuất trích đúng các số phân tích mà nó dựa vào, có phần "What we didn't suggest, and why", và mở `/bots/new/:strategy` với các giá trị đó điền sẵn dưới dạng AI parameters.

### 8.2 Màn tạo bot (`/bots/new/:strategy`)

- "Before it starts" chạy dry run trên form chưa lưu (DEC-56); bot Perps có thêm check "Leverage on SoDEX" (`leverage_conflict`, DEC-58): chặn khi có vị thế / bot DRIFT khác dùng cùng symbol với thiết lập khác, chỉ khác cài đặt thì cảnh báo + xác nhận riêng. Balance của bot Perps so với margin dùng được (`am` Cross, `ami` Isolated).
Bố cục: header (tên chiến lược, badge engine, badge LIVE · MAINNET, chip disabled "Paper · Coming soon"), panel trực quan, panel tham số, panel "Before it starts".

**Panel tham số (DEC-68, lệch artboard có chủ đích theo yêu cầu người dùng).** Field spec, label, rule giữ nguyên STRATEGIES.md; chỉ đổi thứ tự và chỗ hiện:
- Section theo thứ tự: **Market** → **Amount** (ô vốn ngay sau Market) → **Strategy** → **Risk** → **Advanced settings** (đóng mặc định, nhớ trạng thái mở/đóng trong trình duyệt). Bảng field của từng section: UI_REVIEW G3, code ở `apps/web/src/features/bots/fields.ts` (`amount`, `advanced`, `row`, `width`).
- Dưới Amount: "Available: X USDC on Spot / Perps" (từ `/api/v1/portfolio`, thiếu thì "Available: Not available"); DCA có câu "Your total is the base order plus every safety order." và "Max capital used" / "Max margin used" (cùng công thức `capitalOf`); Perps có "Position up to ≈ margin × leverage"; Funding Arb có "Split 50/50".
- Hai ô cùng hàng (Base + Safety, Margin + Leverage, Lower + Upper) xuống một cột dưới 480 px.
- Advanced đóng: dòng tóm tắt (lựa chọn hiện tại · "{n} optional not set"); có field cần giá trị thì "{n} fields need a value" màu đỏ. Lỗi server ở field trong Advanced thì tự mở và focus field lỗi đầu tiên. Ô **Bot name** nằm cuối Advanced.
- AI parameters báo cần vốn → cuộn tới, focus và viền lỗi ô vốn (UI_REVIEW E7).
- Preview chưa có dữ liệu: dải thấp ~72 px "Fill in the settings to see the preview."; desktop cột preview dính đỉnh khi cuộn. Dưới 1024 px: preview rỗng nằm sau Amount, có dữ liệu thì nằm ngay trước Advanced; Save draft / Start on mainnet là thanh dính đáy trên bottom nav, còn thiếu điều kiện thì bấm Start cuộn tới mục đầu tiên còn thiếu.

**Panel trực quan** có 2 tab: `Preview` (mặc định) và `Backtest` (mục 11). Tab Preview được vẽ lại mỗi khi field thay đổi:
- Grid (spot / futures): biểu đồ giá với dải grid, mỗi level một đường, nhãn Upper / Last / Lower / Stop. Với futures thì thêm giá thanh lý **lấy từ SoDEX**, DRIFT không tự tính.
- DCA (spot / futures): thang lệnh gồm base và các safety order, kèm % biến động, giá, khối lượng; đường take-profit.
- Recurring Buy: 6 lần mua tiếp theo và tiến độ ngân sách.
- Rebalancing: thanh tỷ trọng mục tiêu và dải cho phép của từng tài sản.
- Funding Arbitrage: chân spot + chân perp = phơi nhiễm ≈ 0, kèm 21 kỳ funding gần nhất.
- TWAP: timeline các lát lệnh, khối lượng và khoảng cách giữa các lát.

**AI parameters (kiểu Bitget). Không có tab.** Chỉ có một nút chuyển trạng thái trong panel tham số: `Clear parameters` khi đang có giá trị do AI điền, và `✦ AI parameters` sau khi đã xoá.
1. Mở màn hình thì gọi engine đề xuất (mục 10) với (strategy, market, user). Trong lúc chờ: field hiện skeleton, nút Start bị disable.
2. Kết quả trả về gồm: giá trị cho mọi field bắt buộc, một dòng "basis", 3 lý do ("Why these values"), timestamp, suggestion id. Giá trị phải đúng quy tắc field và tick / lot / min size của SoDEX; client vẫn validate lại.
3. Field số do AI điền có chip `AI`. Người dùng sửa field nào thì chip của field đó đổi thành `Edited`.
4. `Clear parameters` xoá trống mọi field số (placeholder đổi thành `e.g. <giá trị AI>`), select giữ lựa chọn đầu tiên, và nút đổi thành `✦ AI parameters`.
5. `✦ AI parameters` gọi lại engine và ghi đè. Nếu người dùng đã sửa field, phải hỏi trước: "Replace your N edits with AI parameters?"
6. Đổi market: nếu đang dùng giá trị AI thì gọi lại engine; nếu đã xoá / nhập tay thì giữ giá trị và validate lại.
7. Engine lỗi hoặc chậm quá 5 s: mở form với field trống và thông báo "AI parameters unavailable. Fill manually or try again." Không bao giờ chặn việc tạo bot.
8. Câu chữ luôn có "not a profit forecast". Không hiển thị lợi nhuận kỳ vọng.

**"Before it starts"**: tất cả phải đạt thì Start mới bật; mục nào lỗi thì có link sửa.
- API key còn hiệu lực.
- Builder fee approval ≥ 10 (0.01%) trên Spot và Perps; account của chính builder được miễn (DEC-46, DEC-47).
- Số dư ≥ vốn + phí ước tính.
- Mọi lệnh ≥ min size của SoDEX sau khi làm tròn theo tick/lot.
- 2FA đã bật.
- Nằm trong giới hạn rủi ro của account.
- Giá được cập nhật trong vòng ≤ 5 s.

Sau đó là checkbox xác nhận và nút `Start on mainnet`. Khi bấm: disable nút, gửi đúng một request kèm `Idempotency-Key`, hiện "Start requested · waiting for backend". Bot chỉ chuyển Running khi backend xác nhận và SoDEX đã ack các lệnh đầu tiên.

### 8.3 Trading Agent (`/agent/:botId`)

- Bot `draft` chỉ nằm ở Strategy Lab: `/agent/:botId` của bot `draft` chuyển (replace) sang `/bots/:botId/edit` (DEC-57). Bot `archived` mở được ở chế độ chỉ đọc (DEC-263, thay phần archived của DEC-57): hàng archived ở Strategy Lab có View + Restore; trang bot ghi "This bot is archived", giữ nhật ký, phân tích, cấu hình, Export (bot thật); không có Edit, Start, Archive; thao tác duy nhất là Restore. Không hiện trong thẻ chọn bot.
- Header: tên bot, badge trạng thái kèm reason code, runtime, version cấu hình.
- Thanh vòng đời (Stopped → Starting → Running → Paused → Stopping); bước hiện tại được tô, bước đang chờ backend thì dùng viền nét đứt.
- Các nút theo trạng thái: Pause / Resume / Start…, "Stop agent…" đặt tách riêng ở cuối trang.
- Bảng "Decisions & actions" (time, decision, why, result), thẻ cấu hình kèm nút "Edit bot", thẻ lỗi gần đây có mã lỗi.
- **Ô "Open orders"** (#527, mockup `docs/mockups/agent-position-hold`): con số lớn = số lệnh đang mở; hai dòng nhỏ bên dưới theo sổ của chính bot (không phải vị thế cả tài khoản):
  - đang giữ vị thế: `Long` (success) / `Short` (danger) + `{size} USDC at {price}` (size = khối lượng × giá vào trung bình), dòng 2 `Unrealized {value} USDC` (màu theo dấu);
  - **Unrealized PnL** = khối lượng có dấu × (**giá khớp gần nhất** − giá vào trung bình), chưa trừ phí, tính bằng decimal. Giá khớp gần nhất là `md:last` của marketdata, cùng nguồn và cùng quy tắc hết hạn (khoá Redis 60 s) với Profit since start; không phải mark price. Không có giá thì `Not available`, không bao giờ 0;
  - phẳng mà còn đúng một lệnh đang mở: `Buy` / `Sell {size} USDC at {price}` + `No position yet` (nhiều lệnh thì chỉ `No position yet`); phẳng, không lệnh: `No open position`;
  - **giữ ô như cũ** (không thêm dòng nào, không hiện `No open position`): bot nhiều sổ (`news_signal`, copy trade nhiều market, `funding_arb`, `rebalancing`; phương án riêng sau), bot không có sổ (grid…), bot đã dừng / archived, vị thế thật lệch sổ cái.
- **Ô "Last decision"** (#527, chỉ Volume Builder): giờ của decision giữ nguyên; dòng 1 `Hold {n} s` (`holdSecs` của lượt hiện tại); dòng 2 `Starts when filled` (lệnh vào chưa khớp), `{n} s left` (đếm ngược mỗi giây tới `holdUntil`, chạy trên trình duyệt theo giờ server, không âm, không tăng số lần gọi API), `Hold finished · exiting` (quá `holdUntil`). Không có lượt, bot không chạy, hoặc thoát sớm trước `holdUntil`: không có dòng nào. Số đếm không nằm trong vùng `aria-live`; chỉ câu trạng thái (không có số giây) được đọc một lần khi đổi.
- **Pool Bot** (`pool_maker`, DEC-446, DEC-447; web ở P3 #759): nguồn số liệu của trang là `GET /api/v1/bots/:id/pool` (`poolStatusResponseSchema`: bậc × phía với trạng thái, `resumesAt`, lệnh con, `sizeUsd`, `refillsLastHour` / `refillCap`, `inBand24hPct` + `inBandHours`, lệnh đóng, phần của sổ theo band × phía) và `GET /api/v1/team/venues/ondo/markets/:market/orderbook` (Live quotes, form tạo). Khối lượng / chi phí / phí / lãi lỗ dùng khối `volumeMaker` của chi tiết bot như Market Making, ẩn dòng self-trade. `pool: null`, `mid: null`, `bookUsd: null`, `inBand24hPct: null` → "Not available", không bao giờ 0. `inBandHours` < 24 nghĩa là số đo chưa đủ 24 giờ: ô ghi số % và dòng nhỏ "last {h} h" (P3, chờ PM duyệt câu chữ). Web (P3 #759, `docs/mockups/pool-bot`): thẻ số liệu bỏ self-trade và mục tiêu khối lượng, Inventory có đơn vị base + USD; "Levels now" (một dòng mỗi bậc × phía, trạng thái + giờ chạy lại); "Your share of the book" (`sharePct` của API, ghi rõ không phải ước tính thưởng); Live quotes đọc sổ Ondo, YOU kèm nhãn L1·2 ghép theo phía + giá với lệnh con; ô Rewards "Not available · check on Ondo Perps" như mọi bot Ondo.

### 8.4 Sửa bot (`/bots/:botId/edit`)
- Khoá: strategy, market, mode. Muốn đổi thì Stop rồi Duplicate.
- Field cần re-grid (range, levels, spacing, investment, size DCA): huỷ lệnh rồi đặt lại; dialog ghi rõ số lệnh và khoảng trống ~2 s.
- Field áp dụng ngay (stop, take profit, max loss, hành động kết thúc): không đụng tới lệnh.
- "Retune with AI": điền giá trị đề xuất mới vào các field sửa được, đánh dấu thay đổi, rồi đi qua cùng dialog diff + apply.
- Có lịch sử version.

### 8.5 Settings (`/settings`)
Các tab: SoDEX access · Security · Notifications · Connected apps · Trading defaults · Profile.
- **SoDEX access:** account, key `••last4`, ngày hết hạn, lần dùng gần nhất, quyền (Read ✓, Place/cancel ✓, Withdraw/transfer ✕ never), Renew key (ký), Disconnect (dialog + 2FA). Thẻ builder fee: Approved 0.01% → `Revoke (set to 0)…` (dialog + ký + 2FA); Revoked → `Sign to approve 0.01% again`.
- **Ondo Perps** (DEC-421, #678; bản phác `docs/mockups/ondo-team` 01, 02): tab có nhãn "Team", chỉ hiện khi `/features.ondoTeam` (role `team` và `ONDO_ENABLED` bật). Chưa có key: banner team test, chọn Mainnet / Sandbox, Key ID + Secret (ẩn, nút Show, không lưu ở client sau request), "Check and save key" giữ trạng thái chờ tới khi backend trả; lỗi theo `code` (`ONDO_KEY_SCOPE_INVALID` + `details.reason`, `STATE_CONFLICT` `key_exists`, `ONDO_REJECTED`, `ONDO_UNAVAILABLE`), secret bị xoá sau mỗi lần gửi. Đã có key: `••last4`, quyền trên Ondo, IP whitelist (`[]` → "None" + cảnh báo cam; `null` → "Not available"), ba dòng quyền như SoDEX access, "Remove key…" (dialog, `DELETE`). Chưa hiện: IP server DeskLabs (chưa có cấu hình), Last used, thẻ phí, danh sách bot Ondo (chưa có API).
- **Security:** bật 2FA (QR → mã 6 số → backup code), các phương thức đăng nhập, danh sách phiên đăng nhập có nút sign out.
- **Notifications** (docs/NOTIFICATIONS.md, DEC-170; artboard NT-Settings, NT-Connect):
  - **Bảng "What you get":** mỗi nhóm một dòng, ba kênh in-app / email / Telegram. Mặc định và nhóm luôn bật xem docs/NOTIFICATIONS.md mục 4.
    - Bot problems luôn bật, switch bị disable.
    - Nhóm chỉ in-app thì ô email bị khoá.
    - "Team updates" (`teamOps`) chỉ hiện cho role `team` và chỉ có kênh Telegram (DEC-191).
  - **Thẻ Telegram** (chỉ khi `TELEGRAM_ENABLED`; tắt thì thẻ ghi "Coming soon"). Mọi trạng thái lấy từ `GET /api/v1/telegram/link`:
    - **Chưa kết nối:** "Get alerts on Telegram" + "Connect Telegram". Bấm thì mở dialog hai bước: QR + "Open Telegram" (deep link `t.me/desklabsbot?start=<token>`, sống 10 phút, dùng một lần), chờ tới khi user bấm Start, rồi "Telegram connected" với danh sách nhóm sẽ nhận. Link hết hạn thì có "Get a new link".
    - **Đã kết nối:** "Connected as @username · since …", "Send a test" (3 lần / giờ), "Disconnect" (dialog liệt kê hậu quả; không hỏi 2FA vì chỉ giảm quyền).
    - **Bị chặn** (Telegram trả 403): "Paused · bot blocked" + "Connect again".
  - **Lệnh trong bot:** `/start`, `/status`, `/stop`, `/help` (docs/NOTIFICATIONS.md mục 5). Không lệnh nào đổi trạng thái bot. `/stop` gỡ kết nối giống Disconnect.
- **Connected apps** (MCP, DEC-167, DEC-215): app AI user đã cho phép qua OAuth. Mỗi dòng: tên client (dữ liệu client tự khai, luôn kèm host), quyền bằng lời thường, lần dùng cuối; nút "Revoke" mở dialog, thu hồi có hiệu lực ngay. Rỗng: "No apps connected yet."
- **Trading defaults:** Mode = LIVE (chỉ đọc, ghi "Paper trading: coming soon"), max loss mặc định, múi giờ, định dạng số.
- **Profile:** tên, email, export CSV, xoá tài khoản (chỉ bật khi mọi bot đã dừng).

---

### 8.x Overview — Watchlist (DEC-74)
- Danh sách riêng (`watchlist_items`), tối đa 8 market Spot hoặc Perps, thứ tự do người dùng chọn. Lần đọc đầu seed từ `goals.markets` (4 cái đầu, perps `<X>-USD`, bỏ market SoDEX không có); sau đó độc lập với goals, bỏ hết cũng không seed lại.
- API: `GET /api/v1/watchlist`, `PUT /api/v1/watchlist` (thay toàn bộ, `Idempotency-Key`, market phải có trong `/api/v1/markets` đúng engine, > 8 hoặc trùng → `VALIDATION_FAILED`). `GET /api/v1/overview` trả `watchlist[]` có `engine`, `price` (perps: mark price; spot: giá gần nhất `md:last`), `change24hPct`, `spark`.
- Thẻ: tiêu đề + nút bút chì "Edit watchlist"; dòng phụ "Price · 24h"; chip "Spot" / "Perps" cạnh tên; thiếu giá ghi "Not available", không lọc mất dòng. Rỗng: "Your watchlist is empty." + "Add market".
- Bấm một dòng mở menu: "New bot on <market>" (→ `/bots?tab=catalog&market=&engine=`, catalog chỉ còn chiến lược dùng được market đó; link "Set up …" mang `market` sang Create để điền sẵn) và "Remove".
- Chế độ sửa: mỗi dòng có tay kéo, ▲ ▼ ("Move <market> up/down"), × ("Remove <market>"); "+ Add market" mở chọn Perps/Spot + `MarketPicker` (market đã có: disabled, "Added"); đủ 8 thì disabled, ghi "Up to 8 markets"; "Save" giữ "Saving…" tới khi API trả về; "Cancel" bỏ thay đổi.
- `MarketPicker` (màn Create / Edit): dưới ô market có nút ☆ / ★ "Add to watchlist" / "On watchlist · remove <market>".

### 8.x Portfolio — số dư theo engine (DEC-58)
- Dưới 4 ô tổng có hàng "Accounts": thẻ Spot (Value, Available USDC, In orders) và thẻ Perps (Account value theo index, Usable as margin = `am`, Usable for isolated = `ami`, Margin in use, Unrealized PnL, Open positions, haircut của Multi-Asset Margin, cảnh báo USDC âm).
- Tab "Balances": Spot (từng coin) và Perps (bảng collateral: Asset · Balance · Index price · Value · Ratio · Counts as margin).

### 8.x Copy Trading (DEC-163)

Chỉ hiện cho tài khoản được bật AI Desk (như S12, DEC-161). Sidebar: nhóm "Copy Trading" gồm "Find traders" và "Following", cuối khối main ngay trước TEAM (sau Execution & Orders và Risk Center; DEC-181 thay vị trí "ngay sau Strategy Lab" của DEC-163). Artboard: canvas "AI Desk redesign", hàng "Copy Trading v1". Logic: DEC-163, STRATEGIES.md S12.1.

Route đã chốt (DEC-179). Thẻ Copy Trade ở Strategy Lab dẫn tới `/traders`; màn sửa bot copy khoá trader và danh sách market.

| Route (DEC-179) | Màn | Ghi chú |
|---|---|---|
| `/traders` | Find traders (`Leaders`) | Thẻ trader Hyperliquid; tab Steady / Top earners · 30D / Long holders / All; hướng dẫn 3 bước; dòng "N of 200 … hidden"; hết chỗ copy → "Follow · copy later" |
| `/traders/:address` | Trader profile (`WalletStats`) | 4 chỉ số kèm một câu giải thích; checklist "good fit"; thay đổi vị thế gộp 60 giây; "Copy future trades" |
| `/bots/new/copy_trade?leader=` | Budget and safety (`CopyBot`) → Review and start (`CopyReview`) | 3 bước; mức an toàn theo S12.1; Review báo market bị bỏ vì trùng bot |
| `/following` | Following (`WhaleWatch`) | Tối đa 5 trader / user; "checked every 2 min"; cảnh báo big move trong app |

Thiếu dữ liệu hiện "Not enough trades" / "History incomplete", không hiện `0` (quy tắc 1.8). Mọi số trên thẻ là lịch sử: "Past results, not a forecast."

### 8.x AI Desk (DEC-105)

> **Hướng mới (DEC-164, DEC-166):** `/desk` sẽ thành AI Desk concept B+ (DEC-166): thẻ Mục tiêu, Needs you có what-if, so sánh phương án, Thành tích, sức khoẻ bot, nút ✦ trên Trading Agent / Portfolio / Strategy Lab, Desk AI panel; artboard hàng "AI Desk · concept B+" (màn chat ở hàng "concept B") trên canvas "AI Desk redesign". Bảng route dưới đây là bản đang chạy (DEC-105); route mới chốt khi code (LLM, giới hạn, lưu trữ đã chốt ở DEC-165).

Chỉ hiện khi team bật ở Users › AI Desk. Sidebar: Trading Agent luôn thứ 3, sau đó AI Desk → Strategy Lab (DEC-108); khi AI Desk bật, AI Analyst rời sidebar và `/analyst` chuyển sang `/desk?tab=bots`. Spec: `docs/AI_DESK_RECOMMENDED.md`.

| Route | Màn | Ghi chú |
|---|---|---|
| `/desk` | AI Desk B+ (BP-Home, BP-Phone; chưa có bot → B-Empty) | Thẻ Mục tiêu (lỗ cho phép = vốn × maxDrop%, lỗ đã dùng = drawdown Risk Center bằng USDC; thiếu → "Not available"; chưa có goals → chỉ "Change goal") → Needs you (tối đa 3, mỗi việc có what-if 7 ngày "Last 7 days, as it is" so với phương án Desk AI chọn, nguồn + "not a forecast") → Your bots (Healthy / Watch / Needs you, bot paper có nhãn PAPER) → link "My suggestions so far" (chỉ đếm lần đã đo). Chưa có so sánh thì web bấm Compare thay user (chỉ tính, không đổi bot). Desk AI panel (báo cáo sáng từ 08:00 giờ địa phương, chip câu hỏi, ô "Ask Desk AI", "Not financial advice", số câu còn lại; LLM tắt → câu mẫu); "Market today" là v2 (ẩn) |
| `/desk?tab=bots` | Your bots (DEC-105) | Nhận xét AI Analyst; `/analyst` chuyển tới đây khi AI Desk bật |
| `/desk/new` | New bot | Recommended của DEC-105: 3 câu hỏi → một đề xuất "Suggested for you"; Goal check không đổi đề xuất; Verified trống |
| `/desk/compare/:whatifId` | Pick a fix (BP-WhatIf) | 2–3 phương án: kết quả 7 ngày, số lượt SoDEX đóng, lượt tệ nhất, ký quỹ mỗi lượt (thiếu → "Not available"); "My pick" + lý do (câu mẫu theo luật chọn); Apply → version mới `param_source = ai`, "Applying vN…" tới khi engine áp; "Keep as it is" không Apply |
| `/desk/record` | Did my suggestions help? (BP-Record) | Mọi lần Apply, kể cả "Made it worse"; "Still measuring" tới 7 ngày sau khi version AI được áp; Switch back chỉ ở "Made it worse" khi bot vẫn ở version AI đó |
| `/desk/history` | History (B-History) | "Questions today: N of 20"; cuộc trò chuyện 90 ngày (Today / Earlier, báo cáo sáng); "What changed" chỉ những gì user bấm (Apply từ đề xuất); "Delete history" có hộp xác nhận |
| ✦ Ask about this (BP-AskHere) | Sheet trên Trading Agent / Strategy Lab / Portfolio | Nút ✦ cạnh bot thật, từng quyết định, tiêu đề Portfolio (chỉ khi bật AI Desk, không cho bot paper); hỏi Desk AI kèm ngữ cảnh, có ô hỏi tiếp "Ask about this …" |
| `/desk/why/:suggestionId` | Why this one | Đọc đúng dữ liệu đã lưu của lần đề xuất, không tính lại; không hiện backtest |
| `/desk/paper/:botId` | Fake-money test | Nhãn PAPER; mọi số là mô phỏng; Stop test không cần 2FA |
| `/desk/paper/:botId/results` | Test results | Kết luận theo quy tắc `paperVerdict`; so với chỉ giữ coin luôn hiện |
| `/desk/paper/:botId/go-live` | Use real money | Tính lại bằng `aiParameters()`, kiểm tra như Start, xác nhận + 2FA, tạo bot **mới** `live` |

## 9. Toàn vẹn dữ liệu (áp dụng cho mọi màn hình)

1. Mọi con số có đơn vị (USDC, USDT, %, ×), và khi cần thì kèm khung thời gian và dòng "Updated hh:mm:ss".
2. Loading → skeleton. Rỗng → empty state rõ ràng kèm bước tiếp theo. Lỗi → thông báo + nút thử lại; không bao giờ hiển thị `0` thay cho giá trị bị lỗi.
3. Dữ liệu cũ (giá / vị thế cũ hơn 30 s **[confirm ngưỡng]**) hiện badge stale kèm thời điểm cập nhật cuối.
4. Giá trị dương/âm luôn có dấu và mũi tên hoặc nhãn, không chỉ dựa vào màu.
5. Giá thanh lý, margin, funding lấy từ SoDEX. SoDEX không trả thì hiện "Not provided", không tự ước tính.
6. Giá làm tròn theo tick, khối lượng theo lot. Dùng `Intl.NumberFormat` theo định dạng số người dùng chọn; bảng dùng tabular numbers.
7. Thời gian hiển thị theo múi giờ trong Settings (mặc định UTC+7, lưu dưới dạng tên IANA).
8. Nội dung phân tích tách bạch *dữ liệu quan sát được*, *diễn giải* và *việc nên kiểm tra*, có nguồn và thời điểm, và ghi "not financial advice / not a forecast".

### 8.x OAuth consent (`/oauth/authorize`, MCP, DEC-167)
- authorization_endpoint của OAuth cho MCP. Chưa đăng nhập: proxy chuyển `/signin?next=…`, đăng nhập (kể cả 2FA nếu bật) rồi quay lại đúng URL.
- api kiểm tra tham số trước (client, redirect_uri, PKCE S256, resource). Client / redirect_uri sai thì hiện "This link isn’t valid." và không redirect; lỗi khác thì trả về client kèm `error`.
- Hiện tên client (không tin cậy) kèm host thật (host của URL client_id hoặc của redirect_uri), không logo / link từ client; danh sách quyền bằng lời thường; quyền không cấp được ghi "Not available for your account"; câu "This app can read your DeskLabs data. It can't place trades, change bots or move funds."
- Chưa kết nối SoDEX: "Connect SoDEX first." + link, nút Allow khoá (Deny vẫn bấm được).
- Allow / Deny: trình duyệt chuyển về `redirect_uri` kèm `code` (hoặc `error`), `state`, `iss`.
