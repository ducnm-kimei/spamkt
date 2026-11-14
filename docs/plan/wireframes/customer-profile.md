# Khách hàng: danh sách và hồ sơ khách

Mục đích: tìm khách trong phạm vi, xem và sửa hồ sơ, gắn SĐT, gộp trùng, xem timeline, ghi nhận đồng ý và xem/ghi dữ liệu da/sức khỏe có log. Vai trò: mọi role có `customer.view` (Chủ sở hữu `all`, Quản lý `branch`, Bác sỹ `all`, Sale/KTV `assigned`); sửa theo `customer.edit`; da/sức khỏe theo `customer.clinical.view` / `customer.clinical.note`; SĐT đầy đủ theo `customer.phone.full`. Story: US-CUS-01…11, US-INB-17 (panel khách trong hộp chat dẫn tới đây). Dữ liệu: `erd.md` mục 9 (S3-01 bổ sung). Bố cục lấy theo demo đã duyệt (`docs/design/demo/src/pages/Customers.tsx`): danh sách dạng bảng trên desktop, thẻ trên mobile; hồ sơ có 5 thẻ "Tổng quan · Lịch sử · Hội thoại · Hồ sơ da & sức khỏe · Đồng ý".

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Customers.tsx` (`Customers`, `CustomerDetail`); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 8, C-3, C-6, C-8, C-9; task S3-18. Khung app (sidebar trái, topbar, thanh điều hướng dưới trên mobile): `app-shell.md`; khung ASCII dưới đây chỉ vẽ vùng nội dung. Không lấy từ demo: "Tổng chi tiêu", lịch sử mua hàng (C-3), "Liệu trình đang sử dụng" (Q-35), SĐT theo tên vai trò (C-6), sửa nhãn/ghi chú không kiểm quyền (C-8), gộp một chạm (C-9).

Ngoài phạm vi S3 (chỗ để sẵn, không hiện nút): "Xuất CSV" (S7, `customer.export`), "Tạo lịch hẹn", lịch hẹn sắp tới, liệu trình, tổng chi tiêu (S4+), "Không nhận tin marketing" (S6).

## Desktop: danh sách khách

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ MỖI KHÁCH HÀNG LÀ MỘT CÂU CHUYỆN                  (khung app, chuông: app-shell.md)          │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [1] Khách hàng  [128 hồ sơ]                                              [+ Thêm khách hàng] │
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
│ [12] Lọc: Tất cả ▾ (Tin nhắn · Ghi chú · Người phụ trách · Phân loại · Đồng ý · Hồ sơ da)    │
│ Hôm nay                                                                                      │
│  09:41  💬 Hội thoại Zalo Q.1 · 6 tin · "Chị ơi còn lịch chiều nay…"        [Mở hộp chat]    │
│  09:45  📝 Ghi chú nội bộ · Lan: "Khách muốn peel, hẹn tư vấn"                               │
│  09:46  👤 Lan được tự gán làm Sale phụ trách                                               │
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
| Quản lý | cơ sở chính trong cơ sở được gán | có | che, bấm xem đầy đủ | xem + ghi | có (cả hai hồ sơ trong phạm vi) |
| Bác sỹ | tất cả | không (chỉ ghi chú chuyên môn) | che | xem + ghi | không |
| Sale | khách mình phụ trách | khách mình | che | **thẻ không có nội dung** | chỉ khi phụ trách cả hai hồ sơ (`customer.edit` `assigned` phủ cả hai) |
| KTV | khách mình phụ trách | không | che | xem + ghi chú buổi làm (khách mình) | không |

## S4: lịch hẹn của khách

Story: US-BKG-09 (tạo lịch), US-BKG-11 (lịch sử lịch hẹn), US-BKG-08. Quyền: `appointment.view`, `appointment.create` (`permissions.md` §7.2). Tên khách theo `customer.view`, SĐT che; dữ liệu giả.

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
