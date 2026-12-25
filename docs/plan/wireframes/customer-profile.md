# Khách hàng: danh sách và hồ sơ khách

Mục đích: tìm khách trong phạm vi, xem và sửa hồ sơ, gắn SĐT, gộp trùng, xem timeline, ghi nhận đồng ý và xem/ghi dữ liệu da/sức khỏe có log. Vai trò: mọi role có `customer.view` (Chủ sở hữu `all`, Quản lý `branch`, Bác sỹ `all`, Sale/KTV `assigned`); sửa theo `customer.edit`; da/sức khỏe theo `customer.clinical.view` / `customer.clinical.note`; SĐT đầy đủ theo `customer.phone.full`. Story: US-CUS-01…11, US-INB-17 (panel khách trong hộp chat dẫn tới đây). Dữ liệu: `erd.md` mục 9 (S3-01 bổ sung). Bố cục lấy theo demo đã duyệt (`docs/design/demo/src/pages/Customers.tsx`): danh sách dạng bảng trên desktop, thẻ trên mobile; hồ sơ có 5 thẻ "Tổng quan · Lịch sử · Hội thoại · Hồ sơ da & sức khỏe · Đồng ý".

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Customers.tsx` (`Customers`, `CustomerDetail`); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 8, C-3, C-6, C-8, C-9; task S3-18. Khung app (sidebar trái, topbar, thanh điều hướng dưới trên mobile): `app-shell.md`; khung ASCII dưới đây chỉ vẽ vùng nội dung. Không lấy từ demo: "Tổng chi tiêu", lịch sử mua hàng (C-3), "Liệu trình đang sử dụng" (Q-35), SĐT theo tên vai trò (C-6), sửa nhãn/ghi chú không kiểm quyền (C-8), gộp một chạm (C-9).

Các phần mở sau S3: Nhập khách / Xuất danh sách (S7, theo các mục S7 bên dưới), "Tạo lịch hẹn", lịch hẹn sắp tới, liệu trình, tổng chi tiêu (S4+), "Không nhận tin marketing" (S6).

## Desktop: danh sách khách

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ MỖI KHÁCH HÀNG LÀ MỘT CÂU CHUYỆN                  (khung app, chuông: app-shell.md)          │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [1] Khách hàng  [128 hồ sơ]                                              [+ Thêm khách hàng] │
│                                                        [Nhập khách] [Xuất danh sách]        │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [2] ⚠ Có 2 hồ sơ có thể trùng (cùng số điện thoại).                         [Xem và gộp →]   │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [3] Tìm tên hoặc số điện thoại [                ]  Nhãn ▾  Nguồn ▾  Phụ trách ▾  Hạng ▾      │
├──────────────────────┬──────────────┬──────────────┬─────────────┬──────────────┬────────────┤
│ Khách hàng           │ Liên hệ      │ Nhãn         │ Cơ sở/Nguồn │ Phụ trách    │            │
├──────────────────────┼──────────────┼──────────────┼─────────────┼──────────────┼────────────┤
│ (TH) Chị Thu Hà      │ 09xx xxx 123 │ VIP          │ Q.1 · Zalo  │ Lan (Sale)   │ Xem hồ sơ →│
│ (M)  Anh Minh        │ —            │ Mới          │ Q.1 · Tay   │ Chưa có      │ Xem hồ sơ →│
│ (K)  Khách Zalo      │ —            │              │ Q.1 · Zalo  │ Chưa có      │ Xem hồ sơ →│
├──────────────────────┴──────────────┴──────────────┴─────────────┴──────────────┴────────────┤
│ [4] Tải thêm…                                                                                │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

1. Tiêu đề + số hồ sơ **trong phạm vi** (tính ở server). "Thêm khách hàng" chỉ khi có `customer.edit` (US-CUS-03): hộp thoại họ tên, SĐT (tuỳ chọn), nguồn.
2. Gợi ý trùng (US-CUS-06): chỉ đếm cặp mà user xem được cả hai; chỉ hiện với người có `customer.edit` phủ cả hai.
3. Tìm: tên (≥ 2 ký tự) hoặc SĐT **đầy đủ** (không tìm một phần SĐT). Lọc ở server; bộ chọn cơ sở chỉ là bộ lọc.
4. Cursor 30 dòng. Khách đã gộp không hiện.

S7 (US-CUS-12, -13): [Nhập khách] cần `customer.import`; [Xuất danh sách] cần `customer.export` cùng `customer.view`, mỗi nút ẩn khi thiếu quyền. Khác demo: “Xuất CSV” → “Xuất danh sách”, file `.xlsx` (Q-67 (1a)); demo không có nhập.

## Desktop: hồ sơ, thẻ "Tổng quan"

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ ← Khách hàng                                                                                 │
│ [5] (TH) Chị Thu Hà                     [VIP] [Liệu trình trị mụn]                           │
│     09xx xxx 123 [Xem SĐT đầy đủ] · Cơ sở chính: Q.1 · Nguồn: Zalo                           │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [6] Tổng quan · Lịch sử · Hội thoại · Hồ sơ da & sức khỏe · Đồng ý                           │
├───────────────────────────────────────────────┬──────────────────────────────────────────────┤
│ [7] Thông tin khách hàng          [Chỉnh sửa] │ [9] Định danh                                │
│ Họ tên        Nguyễn Thu Hà                   │ Zalo cơ sở Q.1 · tên Zalo "Thu Hà"           │
│ Ngày sinh     18/08/1992                      │ SĐT 09xx xxx 123            [Đổi] [Gỡ]       │
│ Giới tính     Nữ                              │ Zalo ID luôn đi kèm tài khoản Zalo của       │
│ Địa chỉ       Quận 3, TP.HCM                  │ từng cơ sở.                                  │
│ Hạng          VIP        Giai đoạn  Tư vấn    │──────────────────────────────────────────────│
│ Nhãn          VIP, Liệu trình trị mụn  [+]    │ [10] Người phụ trách                         │
│ [8] Trường tuỳ biến                           │ Sale: Lan          [Đổi] (chỉ chat.assign)   │
│ Nghề nghiệp   Nhân viên văn phòng             │ KTV:  Hoa                                    │
│ Sở thích      Buổi chiều, yên tĩnh            │──────────────────────────────────────────────│
│ Ghi chú khách                                 │ [11] Có thể trùng                            │
│ [Ưu tiên lịch buổi chiều…                ]    │ "Thu Hà" · cùng SĐT        [Gộp hồ sơ…]      │
└───────────────────────────────────────────────┴──────────────────────────────────────────────┘
```

5. Đầu hồ sơ: tên (tên là SĐT thì che theo quyền), nhãn, SĐT che; nút "Xem SĐT đầy đủ" chỉ khi có `customer.phone.full`, bấm mới gọi API và ghi audit `customer.phone_viewed` (US-CUS-04).
6. Thẻ: "Hồ sơ da & sức khỏe" luôn hiện tên thẻ; nội dung chỉ tải khi mở thẻ (không tải sẵn).
7. Chỉnh sửa (`customer.edit`): form theo `version`; xung đột → "Hồ sơ vừa được người khác sửa. [Tải lại]". Bác sỹ/KTV không có `customer.edit`: không có nút.
8. Trường tuỳ biến do Chủ sở hữu định nghĩa ở Cài đặt → Trường dữ liệu khách; kiểm kiểu ở server.
9. Định danh (US-CUS-05): mỗi Zalo một dòng kèm tài khoản Zalo của cơ sở; SĐT thêm/đổi/gỡ; SĐT trùng khách khác → hộp "SĐT này đã có ở hồ sơ khác. [Mở hồ sơ] [Gộp…]" (chỉ khi xem được hồ sơ kia).
10. Người phụ trách (US-INB-10): xem cho mọi người; thêm/đổi/gỡ chỉ với `chat.assign` phủ cơ sở.
11. Gộp (US-CUS-06): hộp thoại hai cột so sánh, chọn hồ sơ giữ lại, cảnh báo "Không hoàn tác được"; không có gợi ý gộp theo Zalo ID giữa hai tài khoản (Q-07).

## Thẻ "Lịch sử" (timeline) và "Hội thoại"

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ [12] Lọc: Tất cả ▾ (Tin nhắn · Ghi chú · Người phụ trách · Phân loại · Đồng ý ·                │
│ Hồ sơ da · Campaign)                                                                         │
│ Hôm nay                                                                                      │
│  09:41  💬 Hội thoại Zalo Q.1 · 6 tin · "Chị ơi còn lịch chiều nay…"        [Mở hộp chat]    │
│  09:45  📝 Ghi chú nội bộ · Lan: "Khách muốn peel, hẹn tư vấn"                               │
│  09:46  👤 Lan được tự gán làm Sale phụ trách                                               │
│  09:50  📣 Campaign · Chăm sóc sau Peel · Đã gửi                                              │
│ Hôm qua                                                                                      │
│  16:20  🏷 Đổi hạng: Mới → VIP · Quản lý Hương                                               │
│  15:02  🔒 Cập nhật hồ sơ da (chỉ hiện với người có quyền, không nội dung)                   │
│ [Tải thêm…]                                                                                  │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [13] Hội thoại: Zalo Q.1 · 42 tin · Đang xử lý                               [Mở hộp chat]   │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

12. Timeline (US-CUS-07): cursor 30 mục; mỗi loại mục lọc theo quyền riêng (tin/ghi chú theo `chat.view`); SĐT trong nội dung che theo quyền. S4 thêm "Lịch hẹn" vào cùng danh sách.
13. Chỉ hội thoại user xem được theo `chat.view`; không có thì "Không có hội thoại trong phạm vi của bạn".

S7 (US-CUS-14): bộ lọc thêm “Campaign”, mục “📣 Campaign · <tên hoặc 'Campaign'> · Đã gửi / Gửi lỗi”, kèm thời điểm; không nội dung. Cần `customer.view` phủ khách; chỉ tin `sent`/`failed` trên cả chuỗi hồ sơ gộp, không mục `skipped`. Tên campaign chỉ hiện khi `campaign.create` hoặc `campaign.approve` phủ cơ sở, không thì nhãn “Campaign” (`permissions.md` §7.8 mục 4). Khác demo: mục Campaign trên timeline; nội dung tin chỉ mở trong hộp chat theo `chat.view`.

## Thẻ "Hồ sơ da & sức khỏe" và "Đồng ý"

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ [14] 🔒 Mỗi lần xem được ghi nhật ký. Cần quyền riêng và đồng ý của khách.                   │
│ [Đã có đồng ý · phiên bản 1 · 05/11/2026]                                                    │
│ Đánh giá chuyên môn                                           [Sửa] (customer.clinical.note) │
│ Tình trạng da      Da hỗn hợp, thiếu ẩm nhẹ                                                  │
│ Dị ứng             Không ghi nhận                                                            │
│ Chống chỉ định     Tránh retinol 48 giờ trước peel                                           │
│ [15] Ghi chú bác sỹ / buổi làm                                         [+ Thêm ghi chú]      │
│  05/11 · BS. Ánh Dương: Duy trì phục hồi hàng rào bảo vệ da, tái khám sau 2 tuần.            │
│ [16] Ảnh trước / sau                                                   [+ Tải ảnh]           │
│  [ảnh: Trước · 01/10]  [ảnh: Sau · 22/10]                                                    │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [17] Quyền riêng tư & đồng ý                                                                 │
│ Đồng ý xử lý dữ liệu da & sức khỏe        ● Đã đồng ý  [Ghi nhận rút đồng ý]                 │
│ Được khách xác nhận trực tiếp tại cơ sở · KTV Hoa · 05/11/2026 · phiên bản 1                │
│ Lịch sử: 05/11 đồng ý (Hoa)                                                                  │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

14. Mở thẻ = một lần xem (US-CUS-09): API ghi `customer.clinical_viewed` cùng transaction rồi mới trả dữ liệu; phản hồi `no-store`. Rời thẻ thì xóa dữ liệu khỏi bộ nhớ đệm của client (không giữ trong cache truy vấn).
15. Ghi chú append-only có tác giả, thời điểm (US-CUS-10); KTV chỉ với khách được chỉ định.
16. Ảnh chỉ qua URL ký sẵn ≤ 5 phút; không có thumbnail công khai; tải lên bỏ EXIF.
17. Đồng ý (US-CUS-08, Q-28): ghi nhận/rút cần `customer.clinical.note`; append-only; có lịch sử.

## Mobile (≤ 40 ký tự)

```
┌──────────────────────────────────────┐
│ ← Khách hàng                         │
│ (TH) Chị Thu Hà            [VIP]     │
│ 09xx xxx 123 · Q.1                   │
│ [Xem SĐT đầy đủ]                     │
├──────────────────────────────────────┤
│ Tổng quan │ Lịch sử │ Hội thoại │ … ▸│
├──────────────────────────────────────┤
│ Thông tin khách hàng     [Sửa]       │
│ Ngày sinh   18/08/1992               │
│ Hạng        VIP                      │
│ Nhãn        VIP, Trị mụn  [+]        │
│ Ghi chú khách                        │
│ [Ưu tiên buổi chiều…   ]             │
├──────────────────────────────────────┤
│ Người phụ trách                      │
│ Sale: Lan                            │
├──────────────────────────────────────┤
│ Chat•   Khách   Lịch   ⋯ Thêm        │
└──────────────────────────────────────┘
```

- Danh sách trên mobile: mỗi khách một thẻ (tên, SĐT che, nhãn, cơ sở · nguồn); thẻ hồ sơ cuộn ngang.
- Thanh điều hướng dưới: chỉ các module đã có (Chat, Khách, …); không hiện mục của S4+.

## Trạng thái rỗng, đang tải, lỗi

- Danh sách rỗng: "Chưa có khách nào trong phạm vi của bạn." Có bộ lọc: "Không có kết quả phù hợp. Hãy thử thay đổi bộ lọc."
- Hồ sơ ngoài phạm vi / tenant khác / đã gộp vào hồ sơ ngoài phạm vi: "Không tìm thấy hồ sơ trong phạm vi của bạn." (404 cùng thân lỗi).
- Thẻ da/sức khỏe: thiếu quyền → "Bạn không có quyền xem dữ liệu da & sức khỏe." (không gọi API); chưa có đồng ý → "Khách chưa đồng ý xử lý dữ liệu sức khỏe. Vui lòng cập nhật tại thẻ Đồng ý."; lỗi ghi log xem → "Không mở được hồ sơ da. [Thử lại]" (không hiện dữ liệu).
- Đang tải: khung xương; lỗi tải: "Không tải được. [Thử lại]".

## Biến thể theo quyền

| Người dùng | Thấy khách | Sửa | SĐT | Da/sức khỏe | Gộp |
| --- | --- | --- | --- | --- | --- |
| Chủ sở hữu | tất cả | có | che, bấm xem đầy đủ | xem + ghi | có |
| Quản lý | cơ sở chính trong cơ sở được gán (bỏ ở S15) | có | che, bấm xem đầy đủ | xem + ghi | có (cả hai hồ sơ trong phạm vi) |
| Bác sỹ | tất cả | không (chỉ ghi chú chuyên môn) | che | xem + ghi | không |
| Sale | khách mình phụ trách | khách mình | che | **thẻ không có nội dung** | chỉ khi phụ trách cả hai hồ sơ (`customer.edit` `assigned` phủ cả hai) |
| KTV | khách mình phụ trách | không | che | xem + ghi chú buổi làm (khách mình) | không |

## S4: lịch hẹn của khách

Story: US-BKG-08 (tạo lịch), US-BKG-16 (lịch hẹn sắp tới và lịch sử). Quyền: `appointment.view`, `appointment.create` (`permissions.md` §7.2). Tên khách theo `customer.view`, SĐT che; dữ liệu giả.

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ [5] (TH) Chị Thu Hà   [VIP]                                           [14] [Tạo lịch hẹn]    │
│     09xx xxx 123 · Cơ sở chính: Q.1                                                          │
├───────────────────────────────────────────────┬──────────────────────────────────────────────┤
│ ...thẻ Tổng quan (S3)...                      │ [15] Lịch hẹn sắp tới                        │
│                                               │ 15/11 15:00 · Peel da · ◐ Chờ duyệt          │
│                                               │ 18/11 09:30 · Da cơ bản · ● Đã xác nhận      │
│                                               │ [Xem lịch hẹn]                               │
├───────────────────────────────────────────────┴──────────────────────────────────────────────┤
│ Thẻ Lịch sử:                                                                                 │
│  [16] 14/11 15:02  📅 Lịch hẹn Peel da 15/11 15:00 · Đã xác nhận                [Mở lịch]    │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

14. "Tạo lịch hẹn" (trước đó chỗ để sẵn, nay hiện): chỉ khi có `appointment.create` phủ khách; mở form `appointments.md` với khách điền sẵn. Không có quyền: không có nút.
15. "Lịch hẹn sắp tới": tối đa 3, đã sắp theo giờ, chỉ lịch người xem thấy theo `appointment.view`; bấm mở `/lich-hen?id=<uuid>`. Rỗng: "Chưa có lịch hẹn sắp tới."
16. Thẻ Lịch sử thêm mục "Lịch hẹn" (tạo, đổi trạng thái, dời); lọc "Lịch hẹn" thêm vào bộ lọc chú thích 12. Mục ngoài phạm vi `appointment.view` bị ẩn hẳn (không có dòng "đã ẩn"), nên một khách có thể hiện lịch sử khác nhau theo người xem.

Mobile (≤ 40 ký tự): nút "Tạo lịch hẹn" nằm dưới dòng SĐT; "Lịch hẹn sắp tới" là thẻ riêng sau "Thông tin khách hàng", mỗi lịch hai dòng; mục lịch hẹn trong Lịch sử một dòng "15/11 15:00 · Peel da · Đã xác nhận".

Lỗi: tải lịch lỗi "Không tải được lịch hẹn. [Thử lại]" (các thẻ khác vẫn hiện).

| Người dùng | Lịch hẹn sắp tới và Lịch sử | Tạo lịch hẹn |
| --- | --- | --- |
| Chủ sở hữu | mọi lịch | có |
| Quản lý (`branch`) | lịch ở cơ sở mình | có |
| Sale (`assigned`) | lịch của khách mình phụ trách | có, vào "Chờ duyệt" |
| KTV (`own`) | chỉ lịch mình là người làm | không |
| Bác sỹ | theo `appointment.view` | không |

## S7: Hộp thoại nhập khách từ Excel

Story: US-CUS-12; mở từ Nhập khách, quyền `customer.import` phạm vi `branch`/`all` (`permissions.md` §7.8). Khác demo: không có hộp thoại nhập trong demo.

```text
┌────────────────────── Nhập khách từ Excel ─────────────────────────┐
│ [18] 1. Chọn file  →  2. Xem trước  →  3. Kết quả                   │
│ [Tải file mẫu] [Chọn file .xlsx]                                   │
│ .xlsx · ≤ 5 MB · ≤ 5.000 dòng · 1 sheet theo mẫu                    │
│ [19] Xem trước: Hợp lệ 120 · Trùng 3 · Lỗi 2                        │
│ Dòng 1  · 09xx xxx 123 · Hợp lệ                                    │
│ Dòng 12 · SĐT không hợp lệ                                          │
│ Khách nhập không nhận campaign Khách mới;                          │
│ chỉ nhận tin khi đã có chat Zalo                                   │
│                                      [Quay lại] [Xác nhận nhập]    │
│ [20] Đang nhập… 80/125 dòng → Đã tạo 120 · Bỏ qua 3 · Lỗi 2        │
│ Bỏ qua: SĐT đã có trong hệ thống                                   │
│ File gốc xóa sau 7 ngày                                    [Đóng]  │
└───────────────────────────────────────────────────────────────────┘
```

18. File mẫu có cột nhận theo US-CUS-12; cơ sở chính từng dòng phải trong phạm vi (bỏ ở S15). Tối đa 3 lần/ngày/tenant, một lần đang chạy/tenant, tổng khách theo hạn mức gói.
19. Lỗi dòng theo `permissions.md` §7.9: `name_required`, `phone_invalid`, `phone_exists`, `phone_duplicate_file`, `branch_invalid`, `birth_date_invalid`, `gender_invalid`, `tag_unknown`, `too_long`; bảng lỗi chỉ số dòng + mã đã dịch, SĐT xem trước luôn che. Trùng SĐT bỏ qua, không ghi đè/gộp; không dẫn tới hồ sơ ngoài phạm vi. Ghi chú cố định: “Khách nhập không nhận campaign Khách mới; chỉ nhận tin khi đã có chat Zalo”.
20. Sau xác nhận chạy nền, hiển thị tiến độ rồi ba số kết quả; đóng/mở lại xem cùng lần nhập. “File gốc xóa sau 7 ngày” từ lúc tải lên; chỉ người tạo được xem lần nhập. Lỗi theo §7.9, hiện cạnh chọn file hoặc xác nhận, giữ lần nhập hiện tại:

| Mã | Câu hiển thị |
| --- | --- |
| `IMPORT_FILE_INVALID` | File sai mẫu .xlsx hoặc quá giới hạn. |
| `IMPORT_IN_PROGRESS` | Đang có lần nhập chạy. |
| `IMPORT_LIMIT` | Hết lượt nhập hoặc số khách của gói. |

## S7: Hộp thoại xuất danh sách khách

Story: US-CUS-13; mở từ Xuất danh sách. Khác demo: tạo nền và tải `.xlsx` theo Q-67 (1a), thay xuất trực tiếp CSV.

```text
┌────────────────────── Xuất danh sách khách ────────────────────────┐
│ [21] Bộ lọc hiện tại: Cơ sở Q.1 · Nhãn VIP · Phụ trách Lan           │
│ Ô tìm kiếm không áp dụng khi xuất                                  │
│ Dự kiến 1.280 dòng · SĐT luôn được che                              │
│ Cột: Họ tên · SĐT · Cơ sở chính · Nhãn · Hạng · Giai đoạn            │
│      Nguồn · Ngày tạo · Người phụ trách                            │
│ Tối đa 20.000 dòng · 5 lần/ngày/người                              │
│ [22] [Tạo file] → Đang tạo… → [Tải file .xlsx]                       │
│ Link hết hạn sau 5 phút, file xóa sau 24 giờ                        │
└───────────────────────────────────────────────────────────────────┘
```

21. Phạm vi = `customer.view` ∩ `customer.export`, áp thêm bộ lọc hiện tại nhưng bỏ ô tìm kiếm, không xuất khách đã gộp. SĐT luôn che kể cả có `customer.phone.full`; cột cố định như hình, mọi ô kiểu text; không dữ liệu da/sức khỏe, nội dung tin, Zalo ID hay ghi chú.
22. Chỉ người tạo xem/tải lần xuất; tải kiểm lại cả hai quyền trên phạm vi đã chụp: thiếu quyền chức năng → 403, người khác hoặc ngoài phạm vi → 404; link ≤ 5 phút, file xóa 24 giờ từ khi sẵn sàng. Lỗi `EXPORT_LIMIT` (409) hiện ở nút Tạo file: “Vượt giới hạn xuất (20.000 dòng, 5 lần/ngày).” (`permissions.md` §7.9).

Biến thể quyền/mobile cho hai hộp thoại: nút ẩn khi thiếu quyền; mặc định chỉ Chủ sở hữu có quyền nhập/xuất, Quản lý chỉ nhập khi được cấp `customer.import` (tối đa `branch`); xem/tải theo §7.8. Mobile 390 px đưa Nhập/Xuất vào menu “⋯”, hộp thoại thành bottom sheet, bộ lọc/cột/bảng lỗi xếp dọc (≤ 40 cột). Đang tải: skeleton; lỗi tải tiến độ/tạo file: “Không tải được dữ liệu. [Thử lại]”; không tạo yêu cầu mới khi thử tải lại, danh sách rỗng vẫn giữ các nút theo quyền.

```text
+--------------------------------------+
| Khách hàng                       [⋯] |
| [Nhập khách] [Xuất danh sách]        |
| ── Nhập khách từ Excel ──            |
| Hợp lệ 120 · Trùng 3 · Lỗi 2         |
| Dòng 12 · SĐT không hợp lệ           |
| [Xác nhận nhập]                      |
+--------------------------------------+
```

## S15: hồ sơ không cơ sở chính, định danh theo Zalo, xung đột

Nguồn: (ADR 0003; story US-CUS-15, US-CUS-16, US-CUS-17; task S15-07, S15-11, S15-14). Ô "Cơ sở chính" trong các khung ASCII ở trên đúng tới S15 (không sửa khung cũ). Tên và SĐT dưới đây là dữ liệu giả.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ ← Khách hàng                                                                 │
│ Chị Lan  [Hồ sơ tạm] [1]   [Có thể trùng (1)] [2]             [Sửa] [Gộp]    │
│ SĐT 09xx xxx 123  [Xem đầy đủ]    Nguồn: Zalo    Nhãn: Khách mới             │
└──────────────────────────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────┬─────────────────────────────────────────┐
│ Phụ trách                          [3]  │ Zalo                                [4] │
│ Sale phụ trách: Mai                     │ Spa Hoa Mai Q1 · tên Zalo: Lan Ng.      │
│ KTV/bác sỹ quen: —                      │ Spa Hoa Mai Q3 · tên Zalo: Lan          │
│                                         │ [Mở hội thoại] ở từng dòng              │
└─────────────────────────────────────────┴─────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────────────────────┐
│ Có thể trùng                                                            [2]  │
│ Lan Nguyễn · SĐT 09xx xxx 123 · trùng SĐT              [Mở màn gộp]          │
│ Chị Lan · trùng định danh Zalo           Cần hỗ trợ kỹ thuật để xử lý        │
└──────────────────────────────────────────────────────────────────────────────┘
```

1. Nhãn "Hồ sơ tạm": hồ sơ hệ thống tạo khi khách nhắn lần đầu, chưa ai sửa; hồ sơ tạm sạch tự gộp vào hồ sơ trùng (M15).
2. "Có thể trùng": chỉ hiện với người có `customer.edit` phủ cả hai hồ sơ; bấm mở danh sách xung đột. Trùng SĐT → màn gộp US-CUS-06; chỉ trùng định danh Zalo → "Cần hỗ trợ kỹ thuật để xử lý" (M16). Không ghi đè, không gộp ngầm.
3. Khối "Phụ trách" bỏ dòng "Cơ sở chính" từ S15 (A7; M19); tạo khách mới không chọn cơ sở.
4. Khối "Zalo": mỗi dòng một tài khoản Zalo của spa và tên Zalo khách trên tài khoản đó; không hiện `globalId` hay Zalo ID (M13). "Mở hội thoại" theo `chat.view`.

### Biến thể theo quyền

| Role | Thấy | Thao tác |
| --- | --- | --- |
| Chủ sở hữu | mọi khách; SĐT che, bấm xem đầy đủ; nhãn "Có thể trùng" | sửa, gộp, mở danh sách xung đột |
| Quản lý | mọi khách của spa (A12); SĐT che, bấm xem đầy đủ; da/sức khỏe cần đồng ý, ghi log mỗi lần xem | sửa, gộp, mở danh sách xung đột; nhập/xuất vẫn tắt |
| Bác sỹ | như hiện tại (`customer.view` `all`); SĐT che | không sửa hồ sơ; không thấy nhãn "Có thể trùng" |
| Sale | khách mình phụ trách | sửa khách mình; "Có thể trùng" chỉ khi phụ trách cả hai hồ sơ |
| KTV | khách mình phụ trách | không sửa; không thấy nhãn "Có thể trùng" |

## S19/S20: Đơn & thu chi của khách ([T1–T5](../decisions/2026-12-16-customer-orders-payments.md), 16/12/2026)

Tab mới cạnh "Liệu trình" (S13); xem theo `customer.view`, thao tác theo `customer.order`/`customer.payment` (S19-01 thêm quyền).

```
┌─ Thẻ: Tổng quan | Lịch sử | Hội thoại | Liệu trình | [Đơn & thu] | Da & sức khỏe ────┐
│ [1] Công nợ hiện tại: 4.500.000₫ (2 đơn chưa thu hết)              [2] [Thu tiền] │
│ ┌ Đơn #a1b2 · 28/12/2026 · Cơ sở Q.1 ────────────────── Active ────┐               │
│ │ Gói Trị nám Melasma 10 buổi                        18.500.000₫  │               │
│ │ Đã thu 14.000.000₫ (tiền mặt 28/12 · chuyển khoản 30/12)        │               │
│ │ [3] [Thu tiền] [Hủy đơn]                    Còn nợ 4.500.000₫   │               │
│ └───────────────────────────────────────────────────────────────────┘               │
│ ┌ Đơn #c3d4 · 02/01 · Cơ sở Q.1 ─────────────────────────── Active ─┐               │
│ │ Peel da sinh học (dịch vụ lẻ)                       1.850.000₫  │               │
│ └───────────────────────────────────────────────────────────────────┘               │
└───────────────────────────────────────────────────────────────────────────────────┘
  Hộp thoại "Tạo đơn"                        Hộp thoại "Thu tiền"
┌───────────────────────────────┐   ┌───────────────────────────────┐
│ Khách: Chị Thu Hà             │   │ Số tiền [4.500.000] ₫         │
│ Cơ sở [Quận 1 ▾]              │   │ Phương thức [Tiền mặt ▾]       │
│ Dòng (1–20):                  │   │ Gắn đơn [#a1b2 ▾] / Trả chung │
│  [4] [Dịch vụ ▾/Gói của      │   │ Cơ sở [Quận 1 ▾]              │
│      khách ▾] [Giá ₫] [＋]    │   │ Ghi chú nội bộ (tùy chọn)     │
│ [Hủy]            [Tạo đơn]   │   │ [Hủy]               [Ghi thu] │
└───────────────────────────────┘   └───────────────────────────────┘
```

1. Công nợ = tổng đơn `active` − net thu (thu − đảo, kể cả trả chung), tính từ sổ, không cột tay (T3); thu thừa hiển thị "Khách dư X". Card tổng cộng của khách chỉ hiển thị **Đã thanh toán** và **Còn nợ** theo từng đơn hiệu lực (không hiện tổng đơn hiệu lực); khi có tiền chưa gắn đơn hiện thêm **Số dư khách có thể dùng X** và số dư ròng sau bù trừ (**Khách dư sau khi trừ hết công nợ** hoặc **Sau khi dùng hết số dư, còn phải thu**). Mỗi đơn hiệu lực hiện trạng thái **Chưa thanh toán / Thanh toán một phần / Đã thanh toán đủ**, số **Đã thanh toán** và **Còn nợ** (hoặc **Thu thừa**), không hiện dòng tổng của đơn; đơn đã hủy giữ lịch sử **Đã thu**, không hiện còn nợ. Hộp thoại Thu tiền có ô “Dùng số dư khách (có thể dùng X)” khi có tiền chưa gắn đơn; chọn đơn rồi trừ tối đa phần còn nợ của đơn, ghi dòng “Trừ số dư”, đơn chuyển “Đã thanh toán đủ”; lựa chọn đơn hiện số còn nợ của đơn đó.
2. "Thu tiền" từ card nợ = trả chung (không chọn đơn); từ một đơn = gắn sẵn đơn đó. Đảo thu mở từ lịch sử thu, đúng một phiếu, lý do bắt buộc. Đơn đã thu đủ và còn khoản thu đảo được có nút "Ghi khoản thu đúng" (S33-08): ghi khoản đúng gắn đơn đó, rồi đảo khoản gõ nhầm.
3. Hủy đơn cần lý do (đơn bất biến, giữ dòng lịch sử); nút chỉ hiện với `customer.order`, thu/đảo với `customer.payment`. Đơn có khoản thu gắn đơn chưa đảo và người dùng có `customer.payment` hiện checkbox mặc định bật “Hoàn lại {amount} đã thu cho khách” — gửi `reversePayments: true` để tạo đảo thu trong cùng transaction; bỏ chọn thì khoản thu vẫn tính doanh thu; khoản thu trả chung không tự hoàn.
4. Tạo đơn: dòng "Dịch vụ" lấy giá đề xuất từ danh mục (chỉnh được), dòng "Gói của khách" chép giá từ gói — snapshot lúc bán (T1); sau S13-01, bán gói tạo gói + đơn cùng luồng (S20-03).
5. Không thanh toán online, không bán sản phẩm quầy (T1); thiếu `customer.view` thì tab ẩn, không số 0 giả.

Hộp thoại "Tạo gói liệu trình" (S20-03c), thêm hai khối dưới "Ghi chú nội bộ", chỉ khi tạo gói mới:

```
┌ Tạo gói liệu trình ─────────────────────────┐
│ … tiêu đề, dịch vụ, hạn, cơ sở, giá tham khảo, ghi chú │
│ ┌─────────────────────────────────────────┐ │
│ │ [x] Tạo đơn            (cần customer.order)   │ │
│ │     Cơ sở bán [Cơ sở Q1 ▾]                    │ │
│ │     Giá bán (đ) [18.500.000]                  │ │
│ │     [ ] Thu tiền ngay  (cần customer.payment) │ │
│ │         Số tiền thu (đ) [18.500.000]          │ │
│ │         Phương thức [Tiền mặt ▾]              │ │
│ └─────────────────────────────────────────┘ │
│                        [Hủy]  [Tạo gói]       │
└─────────────────────────────────────────────┘
```

- "Tạo đơn" mặc định bật; giá bán chép từ giá tham khảo cho tới khi người dùng sửa tay (sau đó không bị ghi đè). Bỏ chọn thì chỉ tạo gói như cũ.
- "Thu tiền ngay" mặc định tắt, chỉ hiện khi "Tạo đơn" bật; số tiền chép từ giá bán, tối thiểu 1.
- Hủy đơn có dòng gói: "Gói liệu trình không bị hủy theo đơn."; hủy đơn có khoản thu gắn đơn: checkbox hoàn tiền mặc định bật (cần `customer.payment`, xem quyết định 20/12/2026); hủy gói: "Đơn và tiền đã thu không tự hoàn."

## S30: Khách đến, dùng dịch vụ (tại quầy)

Khách đến không hẹn trước: ghi lịch bắt đầu ngay lúc lưu, trừ buổi của gói khi hoàn thành. Quyết định: [V7](../decisions/2026-12-23-balance-voucher-walkin.md).

```
┌─ Khách đến, dùng dịch vụ ────────────────────────────────┐
│ [1] Khách       [ Khách mẫu A                          ] │
│     Cơ sở       [ Cơ sở mẫu                          ▾ ] │
│ [2] Gói đã mua                                           │
│ ┌──────────────────────────────────────────────────────┐ │
│ │ (•) Triệt lông nách                                  │ │
│ │     Liệu trình triệt lông mẫu                        │ │
│ │     Còn 4 buổi   Hạn 29/12/2026   [Sắp hết hạn]      │ │
│ ├──────────────────────────────────────────────────────┤ │
│ │ ( ) Điều trị nám                                     │ │
│ │     Liệu trình trẻ hóa mẫu                           │ │
│ │     Còn 1 buổi   Hạn 31/03/2027                      │ │
│ ├──────────────────────────────────────────────────────┤ │
│ │  ×  Gội đầu dưỡng sinh                      (bị mờ)  │ │
│ │     Còn 3 buổi   Không có hạn                        │ │
│ │     Chỉ dùng tại Cơ sở Q.7                           │ │
│ ├──────────────────────────────────────────────────────┤ │
│ │ ( ) Không chọn gói                                   │ │
│ │     Khi hoàn thành, gói khớp dịch vụ (nếu có) vẫn    │ │
│ │     tự trừ 1 buổi, gói gần hết hạn trước.            │ │
│ └──────────────────────────────────────────────────────┘ │
│ [3] Dịch vụ         [ Triệt lông nách                  ] │
│ [4] Người thực hiện [ Tự chọn người đang rảnh        ▾ ] │
│     Phòng/giường    [ Tự chọn phòng đang rảnh        ▾ ] │
│ Bắt đầu ngay khi lưu, không cần hẹn trước.               │
│ [5] ⚠ Người làm hoặc phòng đang bận. Hãy chọn lại.       │
│ [6]          [Hủy]  [Bắt đầu làm]  [Hoàn thành luôn]     │
└──────────────────────────────────────────────────────────┘
```

1. Nút mở hộp thoại nằm ở thẻ "Tổng quan", thẻ "Liệu trình" và lịch hẹn "Theo ngày" ([appointments.md](appointments.md)). Nút chỉ hiện khi có `customer.view` + `appointment.create` + `appointment.approve` phủ ít nhất một cơ sở (mặc định Chủ sở hữu, Quản lý); server kiểm lại. Mở từ hồ sơ thì khách cố định; mở từ lịch thì tìm và chọn khách trước. Ô "Cơ sở" chỉ có các cơ sở được phủ, chỉ có một thì chọn sẵn. Đổi khách hoặc cơ sở thì chọn lại từ đầu.
2. Dòng gói còn buổi: dùng được xếp trước, rồi gần hết hạn trước. Dòng không dùng được bị mờ, kèm lý do ("Chỉ dùng tại …" hoặc "Cơ sở chưa bật dịch vụ"). Không còn dòng nào dùng được thì tự chọn "Không chọn gói". Thiếu `customer.package` hoặc gói cước không có gói liệu trình: ẩn cả phần gói, vẫn ghi được dịch vụ.
3. Chọn dòng gói thì dịch vụ theo dòng đó, chỉ đọc; "Không chọn gói" thì chọn trong các dịch vụ cơ sở đang bật.
4. Để mặc định thì server chọn người và phòng đang rảnh. Danh sách ghi "(đang rảnh)", "(đang bận)"; người không nhận được lúc này thì không chọn được. Ô "Phòng/giường" chỉ hiện khi dịch vụ cần phòng/giường và có `booking.settings` tại cơ sở (quyền đọc tên phòng); thiếu quyền thì server tự chọn.
5. Trùng lịch theo `overlapPolicy` (Q-105 còn mở, đang dùng mặc định (a)): `block` thì báo như hình; `staff_override` thì mở hộp thoại "Trùng lịch" hỏi lý do rồi mới gửi lại. Lỗi khác (ngoài giờ, không có ca, gói hết buổi…) hiện cùng chỗ.
6. "Bắt đầu làm" để lịch ở "Đang làm"; "Hoàn thành luôn" đưa lịch tới "Hoàn thành" và trừ buổi. Mất mạng hoặc không rõ đã lưu chưa: khóa form, hai nút này thay bằng "Gửi lại", gửi đúng nội dung cũ với cùng khóa chống trùng nên không tạo hai lịch. Đang gửi thì không đóng được hộp thoại.

Bán gói ở màn "Bán lẻ" ([retail.md](retail.md)) cũng có ô "Dùng buổi đầu ngay" (mặc định tắt, chỉ hiện khi đủ quyền walk-in ở cơ sở bán): bán xong mở hộp thoại này với dòng gói chọn sẵn; đóng hay lỗi thì đơn giữ nguyên. Dịch vụ lẻ chưa có ô.

## S34: Nhắn Zalo và Tìm trên Zalo

"Nhắn Zalo" nằm trên hồ sơ khách (US-CUS-21). "Tìm trên Zalo" nằm ở trang Khách hàng khi tìm một SĐT đầy đủ không ra khách (US-CUS-22). Desktop là hộp thoại giữa màn hình; mobile là bottom sheet cùng nội dung.

```
Desktop                                      Mobile (bottom sheet)
┌─ Tìm trên Zalo ───────────────────── × ┐   ┌──────────────────────────────┐
│ Số điện thoại: 0900000000              │   │ Tìm trên Zalo              × │
│ Chọn tài khoản Zalo                    │   │ Số điện thoại: 0900000000    │
│ ┌────────────────────────────────────┐ │   │ (•) Zalo mẫu A               │
│ │ (•) Zalo mẫu A                     │ │   │ ( ) Zalo mẫu B               │
│ │ ( ) Zalo mẫu B      Cần quét lại QR│ │   │     Cần quét lại QR          │
│ └────────────────────────────────────┘ │   │ Mỗi lượt tìm tính vào hạn mức│
│ Mỗi lượt tìm tính vào hạn mức 30/giờ   │   │ (ảnh) Tên trên Zalo          │
│ (ảnh) Tên trên Zalo                    │   │ Có đúng người này không?     │
│ Có đúng người này không?               │   │ Họ tên khách [_____________] │
│ Họ tên khách [_______________________] │   │ [     Tạo khách và nhắn    ] │
│                  [ Tạo khách và nhắn ] │   └──────────────────────────────┘
└────────────────────────────────────────┘
```

Trước khi có kết quả, chỗ ảnh, họ tên và nút tạo được thay bằng nút "Tìm trên Zalo". Hộp "Nhắn Zalo" dùng cùng khung, không có ô họ tên, nút là "Mở hội thoại", "Tìm trên Zalo" hoặc "Xác nhận và nhắn".

| Trạng thái | Hiển thị |
| --- | --- |
| Đang tải / lỗi tải tài khoản | "Đang tải tài khoản Zalo…" / báo lỗi và nút "Thử lại" |
| Không có tài khoản dùng được để tìm | "Không có tài khoản Zalo nào bạn được dùng để tìm." |
| Tài khoản cần quét lại QR | Mờ, không chọn được |
| Đang tìm hoặc đang tạo | Không đóng được hộp thoại, bấm thêm không gửi lại |
| Không thấy, bị chặn tìm, hết lượt, mất kết nối, lỗi | Câu báo tương ứng; không tự thử lại |
| Kết quả hết hạn, khách/tài khoản không còn | Bỏ kết quả, quay về bước chọn |
| SĐT đã thuộc khách khác, xung đột Zalo | Câu báo, không kèm tên hay đường dẫn tới khách kia |
| Họ tên trống | "Vui lòng nhập họ tên khách.", không gửi |
| Dùng lại hồ sơ có sẵn | Thông báo "Đã dùng hồ sơ khách có sẵn.", mở hội thoại |

**Ai thấy nút.** "Nhắn Zalo": `customer.view` + `chat.send` + (`chat.view` hoặc `chat.queue`). "Tìm trên Zalo": thêm `customer.edit` và `customer.view` phạm vi `all` hoặc `assigned`; chỉ hiện khi ô tìm là SĐT đầy đủ, danh sách "Tất cả" đã tải xong và rỗng. Server kiểm lại mọi quyền. SĐT và mã tra cứu chỉ nằm trong bộ nhớ và thân request.
