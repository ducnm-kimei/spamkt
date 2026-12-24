# Mẫu giao diện: App khách hàng

`mockup.html` là mã nguồn của artifact **"spamkt — App Khách Hàng"** (https://claude.ai/artifact/NDx9nrG6qPgNH7SJDQAJCr) mà chủ dự án đưa ngày 05/12/2026. Đây là **chuẩn hình ảnh** cho `apps/customer-web` (sprint S10). Quyết định phạm vi: [`docs/plan/decisions/2026-12-05-customer-app.md`](../../plan/decisions/2026-12-05-customer-app.md) (D1–D12). Kiến trúc: [ADR 0002](../../plan/adr/0002-customer-app.md). Task: [`docs/plan/tasks/S10.md`](../../plan/tasks/S10.md).

## Không phải mã sản phẩm

- Một file HTML tĩnh, **toàn bộ dữ liệu là giả** (khách "Nguyễn Thu Hà", 3 liệu trình, 8 đơn hàng, ảnh da vẽ bằng SVG). Không backend, không API, không đăng nhập.
- Tab "Tin nhắn" của mẫu là **trợ lý AI trả lời bằng regex**. Sản phẩm **không có AI** (D5): tin nhắn đi thẳng tới hộp chat của spa, nhân viên trả lời.
- Không chạy file này trong pipeline, không import, không sửa để "sửa lỗi" sản phẩm. ESLint/Prettier bỏ qua `docs/design/**`. Mở bằng trình duyệt chỉ để xem; chụp ảnh đối chiếu do `make ui-shots` của S10 làm.
- Khi mẫu khác user story/ERD về **nghiệp vụ** (quyền, dữ liệu, trạng thái), nghiệp vụ theo story [`KH-customer-app.md`](../../plan/user-stories/KH-customer-app.md) và bất biến `CLAUDE.md`; mẫu chỉ quyết định **cách trình bày**.

## Token hình ảnh

| Token mẫu | Giá trị | Dùng cho | Sản phẩm |
| --- | --- | --- | --- |
| `--brand` | `#b6457f` | nút chính, tab đang chọn, thanh tiến độ, bong bóng tin của khách | **màu chủ đạo của tenant** (`portal_settings.primary_color`, D10); mặc định lấy giá trị mẫu |
| `--brand-deep` | `#7e2d57` | chữ nhấn, nền thẻ tổng, cuối gradient | sinh từ màu chủ đạo (tối hơn), không nhập tay |
| `--brand-soft` | `#fbeef5` | nền thanh trên, ô ngày, ô chỉ số, ghi chú | sinh từ màu chủ đạo (rất nhạt) |
| `--brand-softer` | `#f6e3ee` | nền thanh tiến độ, nút buổi chưa làm | sinh từ màu chủ đạo |
| `--ink` / `--ink-muted` | `#2a1a24` / `#8a7681` | chữ chính / phụ | cố định |
| `--line` | `#efe2ea` | viền, đường chia | cố định |
| `--surface` / `--bg` | `#ffffff` / `#f7eef3` | thẻ / nền trang | cố định |
| `--success`(`-soft`) | `#1f9d6b` / `#e5f6ee` | nhãn "Đang dùng", "Đã xác nhận" | cố định |
| `--warning`(`-soft`) | `#d08700` / `#fdf3dd` | nhãn "Sắp tới", ghi chú nhắc | cố định |
| `--gold` | `#c79a3b` | hạng thành viên (Phase 2) | chỉ dùng sau cờ Phase 2 |
| `--shadow` | `0 10px 30px rgba(126,45,87,.10)` | bóng thẻ | cố định |
| `--radius` | `18px` | thẻ; hero `24px`; nút nhanh `16px`; ô ảnh `12px`; nhãn tròn `999px` | cố định |
| `theme-color` | `#963b67` | thanh trình duyệt | sinh từ màu chủ đạo của tenant (manifest theo tenant) |

- **Chữ:** hệ thống (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`). Tiêu đề thanh trên 19 px/700; tiêu đề mục 15 px/700; tên thẻ 15 px; chữ thường 13–14 px; chữ phụ 11–12 px; số lớn 22–26 px/800.
- **Chế độ tối:** mẫu không có. S10 sinh bộ tối từ cùng các vai trò token (nền tối, chữ sáng, màu chủ đạo sáng hơn để đạt tương phản AA); ảnh 390/1280 chụp cả sáng và tối (`definition-of-done.md` §7). Màu chủ đạo của tenant phải qua kiểm tương phản AA với chữ trắng; không đạt thì tự làm tối (S10-04).
- **Khung:** mẫu vẽ khung điện thoại 420 px trên desktop. Sản phẩm **không vẽ khung điện thoại**: ≤ 440 px tràn màn hình; rộng hơn thì cột nội dung giữa màn tối đa 480 px, nền ngoài là `--bg` (ảnh 1280 px đối chiếu cột này với khung mẫu).
- **Thanh trạng thái giả** (giờ, sóng, pin) của mẫu **không làm** (là của hệ điều hành).
- **Icon:** mẫu dùng ký tự/emoji (✦ ❀ 🧾 💬). Sản phẩm dùng bộ icon của `apps/customer-web` (cùng nghĩa), có nhãn cho trình đọc màn hình.

## Điều hướng

Thanh dưới 4 tab (nền `--surface`, viền trên `--line`, chừa `safe-area-inset-bottom`, tab đang chọn màu `--brand`, huy hiệu số tin chưa đọc trên tab Tin nhắn):

| Vị trí | Mẫu | Sản phẩm, cờ Phase 2 **tắt** (mặc định, D11) | Sản phẩm, cờ Phase 2 **bật** |
| --- | --- | --- | --- |
| 1 | Trang chủ | Trang chủ | Trang chủ |
| 2 | Liệu trình | Liệu trình | Liệu trình |
| 3 | Đơn hàng | **Lịch hẹn** | Đơn hàng (Lịch hẹn mở từ Trang chủ) |
| 4 | Tin nhắn ("Trợ lý AI") | Tin nhắn (chat với spa thật, D5) | Tin nhắn |

Khách **chưa đăng nhập** vẫn thấy 4 tab; tab 2–4 hiện thẻ "Đăng nhập để xem…" (wireframe `docs/plan/wireframes/customer-app.md` §4). Trang chủ của khách chưa đăng nhập là phần công khai (D2).

## Kiểm kê màn hình, trạng thái, thành phần

Cột **Ánh xạ**: **P1** = làm thật ở Phase 1 (S10); **P2-cờ** = dựng giao diện, ẩn sau cờ Phase 2 theo tenant (`customer_app_phase2`, mặc định tắt, D1/D11), dữ liệu thật khi Phase 2 có backend; **Thay** = thay bằng thứ khác; **Bỏ** = không làm.

### Trang chủ (`viewHome`)

| Phần tử mẫu | Ánh xạ | Ghi chú / task |
| --- | --- | --- |
| Thanh trên "spamkt Spa" + "Thành viên thân thiết" | P1 (đổi chữ) | tên + logo spa từ `portal_settings`; dòng phụ "Thành viên thân thiết" chỉ khi cờ P2 bật, tắt thì dòng giới thiệu ngắn của spa. S10-05 |
| Hero gradient: chữ lồng, tên khách | P1 | tên hiển thị của khách (không SĐT). S10-12 dựng khối, khách chưa đăng nhập thấy ảnh bìa + giới thiệu spa thay hero |
| Nhãn hạng "👑 Hạng Vàng" | P2-cờ | `customers.tier` có sẵn nhưng là phân loại nội bộ; chỉ hiện sau cờ khi Phase 2 có hạng thành viên. S10-12 |
| Ba số: Điểm thưởng, Lượt đến spa, Đã tiết kiệm | P2-cờ | cả hàng số ẩn khi cờ tắt (D11 "thẻ điểm trên trang chủ ẩn"). S10-12 |
| Lối tắt 4 nút: Liệu trình, Đơn hàng, Tư vấn AI, Đặt lịch | P1 + Thay | Liệu trình; **Lịch hẹn** (cờ tắt) / Đơn hàng (cờ bật); **"Nhắn spa"** thay "Tư vấn AI" (D5); Đặt lịch mở luồng đặt lịch (D8), không mở chat như mẫu. S10-05, S10-09 |
| Thẻ "Lịch hẹn sắp tới" (ô ngày, tên dịch vụ, giờ · cơ sở, liệu trình · buổi, nhãn) | P1 | lịch gần nhất trạng thái Chờ duyệt/Đề xuất/Đã xác nhận; nhãn theo trạng thái (Chờ duyệt, Đã xác nhận…). Không lịch: ô trống + nút Đặt lịch. S10-09 |
| "Liệu trình của tôi" + "Xem tất cả ›", 2 thẻ liệu trình | P1 | gói liệu trình thật (D7). S10-08 |
| "Ưu đãi dành riêng cho bạn" (đổi điểm) | P2-cờ | ẩn khi cờ tắt. Không ưu đãi/quảng cáo qua push (D9). S10-12 |

### Liệu trình (`viewTreatments`, `viewCourse`, `sessionRow`, trình xem ảnh)

| Phần tử mẫu | Ánh xạ | Ghi chú / task |
| --- | --- | --- |
| Thẻ tổng: Gói đang có · Buổi đã làm · Buổi còn lại | P1 | tính từ `customer_packages` + `customer_package_usages`. S10-08 |
| Thẻ liệu trình (icon, tên, nhóm, nhãn Đang dùng/Xong, thanh tiến độ x/y buổi, "Buổi tới") | P1 | tên = dịch vụ của gói, nhóm = `services.category`; thêm nhãn "Hết hạn"/"Sắp hết buổi" (nhắc gia hạn, D7). Màu icon theo thứ tự cố định, không nhập tay. S10-08 |
| Chi tiết: thẻ màu tiến độ, "Buổi tiếp theo" | P1 | buổi tiếp theo = lịch sắp tới cùng dịch vụ. S10-08 |
| Dòng thời gian buổi: nút ✓ (đã làm), nút viền đứt (sắp tới), nút số (chưa làm) | P1 | đã làm = lượt trừ buổi (lịch hoàn thành); sắp tới = lịch đã đặt; chưa làm = "Buổi N" (không có kế hoạch từng buổi ở Phase 1). S10-08 |
| Tiêu đề buổi + mô tả | P1 (đổi nguồn) | tiêu đề = tên dịch vụ của lịch; mô tả = ghi chú buổi hiện cho khách (D6); không có trường "mô tả buổi" riêng. S10-08 |
| Ảnh Trước/Sau (2 ô cuộn ngang) + trình xem ảnh toàn màn | P1, **dữ liệu da** | chỉ ảnh hiện cho khách, cần đồng ý trong app, mỗi lần xem ghi audit, URL ký ngắn hạn, không cache offline (D6, bất biến 7). Chưa đồng ý: ô khóa + nút "Xem ảnh và chỉ số da". S10-08 |
| Chỉ số: Điểm sức khỏe da, Mức sắc tố, Đã hoàn tất | P1, **dữ liệu da** | nhân viên nhập ở CRM (bảng chỉ số buổi mới, mã hóa); ô "Đã hoàn tất" giữ. S10-08 |
| Ghi chú KTV (📝) | P1, **dữ liệu da** | chỉ ghi chú buổi không đánh dấu nội bộ (D6). S10-08 |
| Ghi chú nhắc của buổi sắp tới (⏰) | P1 | lời nhắc chung của spa (cài đặt), không phải ghi chú lâm sàng. S10-08 |
| Nút quay lại `‹` | P1 | lịch sử trình duyệt (deep link `/khach/lieu-trinh/<id>`). S10-08 |

### Đơn hàng (`viewOrders`)

| Phần tử mẫu | Ánh xạ | Ghi chú / task |
| --- | --- | --- |
| Toàn tab (cờ tắt) | Thay | thành tab **Lịch hẹn**: Sắp tới + Lịch sử, hủy theo quy tắc spa (D11). S10-09 |
| Thẻ tổng chi tiêu tại spa | P2-cờ | hai mục cạnh nhau **Tổng chi tiêu** (tổng dòng đơn `active` gồm dịch vụ, gói và sản phẩm) và **Số dư** (tiền khách đã trả chưa gắn đơn active, dùng được, từ `creditAvailableVnd`); giữ nguyên khi đổi tab. S20-04 |
| Tab con "Liệu trình" | P2-cờ | lịch sử liệu trình từ `GET me/treatment-history`: gói đã mua (kèm giá, cơ sở, trạng thái) và buổi dịch vụ lẻ đã hoàn thành, không lặp buổi đã trừ từ gói; không lấy dòng dịch vụ lẻ theo đơn để tránh trùng. S20-04 |
| Tab con "Sản phẩm" | P2-cờ | đơn dòng sản phẩm bán lẻ (`kind = 'retail'`) của khách từ `GET me/orders?tab=product`; đơn trộn lọc riêng dòng sản phẩm, tên, đơn giá, số lượng, thành tiền, trạng thái. S20-04 |
| Tab con "Thanh toán" | P2-cờ | cây theo từng đơn (dịch vụ, gói và sản phẩm) từ `GET me/orders` (không lọc tab): dòng đơn, tổng đơn, đã thanh toán, còn nợ/thu thừa, các khoản thu gắn đơn (gồm cả dòng "Trừ số dư") và trạng thái thanh toán. S20-04 |
| Tab con "Lịch sử thu tiền" | P2-cờ | chỉ các lần thu tiền mặt/chuyển khoản/thẻ và đảo thu từ `GET me/payments` (không gồm dòng `credit` "Trừ số dư" — dòng đó ở tab Thanh toán): ngày, số tiền, phương thức/nguồn, cơ sở, các dòng dịch vụ/gói/sản phẩm của đơn (hoặc "Trả chung"). S20-04 |

### Tin nhắn (`viewChat`)

| Phần tử mẫu | Ánh xạ | Ghi chú / task |
| --- | --- | --- |
| Thanh trên "Trợ lý AI · 🟢 Luôn phản hồi" | Thay | tên spa/cơ sở + "Spa thường trả lời trong giờ mở cửa" (không hứa 24/7). S10-10 |
| Bong bóng AI có nhãn "AI · Trợ lý spamkt · Tự động" | Thay | bong bóng tin của spa: tên cơ sở, không nhãn AI. Tin hệ thống (link đăng nhập, xác nhận lịch) không hiện trong chat app. S10-10 |
| Bong bóng của khách + giờ + ✓✓ | P1 | ✓ = spa đã nhận (đã lưu); không "đã xem" (Q-33 (a) giữ nguyên). S10-10 |
| Chỉ báo đang gõ (3 chấm) | Bỏ | không có trạng thái gõ ở Phase 1. |
| Chip trả lời nhanh | Thay | gợi ý câu hỏi cố định cho khách ("Tôi muốn đặt lịch", "Hỏi giá dịch vụ", "Đổi giờ hẹn"…) trong `vi.json`, gửi như tin thường; không trả lời tự động. Mẫu trả lời nhanh của **nhân viên** là quick reply đã có ở hộp chat. S10-10 |
| Ô nhập "Nhắn tin cho spa..." + nút gửi | P1 | chỉ chữ ở Phase 1 (ảnh/tệp để sau, ADR 0002); gửi lạc quan, khóa idempotency. S10-10 |
| Huy hiệu số trên tab | P1 | số tin của spa chưa đọc. S10-10 |

### Thành phần chung

| Thành phần | Ánh xạ | Ghi chú |
| --- | --- | --- |
| `.card` thẻ trắng bo 18 px, bóng | P1 | thành phần `Card` của `apps/customer-web` |
| `.pill` nhãn `ok` / `soon` / `done` | P1 | ánh xạ trạng thái lịch/gói; thêm `danger` cho Từ chối/Đã hủy/Hết hạn |
| `.progress` thanh tiến độ | P1 | có `aria-valuenow` |
| `.tabs` tab con | P1 | Lịch hẹn: Sắp tới / Lịch sử; Đơn hàng (P2-cờ) |
| `.empty` trạng thái trống | P1 | mọi danh sách có trạng thái trống, đang tải (khung xương), lỗi + thử lại |
| `.fade` hiệu ứng vào | P1 | tôn trọng `prefers-reduced-motion` |
| Trình xem ảnh `.viewer` | P1 | đóng bằng nút, chạm nền, phím Esc; khóa cuộn nền; ảnh không tải khi chưa đồng ý |

## Màn không có trong mẫu (wireframe riêng)

Phần công khai (trang chủ khách chưa đăng nhập, danh sách/chi tiết cơ sở, danh sách/chi tiết dịch vụ), mời cài app, đăng nhập (nhập SĐT, đã gửi link, mở link, hết hạn), đồng ý xem dữ liệu da, tài khoản (thông báo, đăng xuất, rút đồng ý), luồng đặt lịch, chọn cơ sở khi chat, trang app tắt/tạm ngưng: [`docs/plan/wireframes/customer-app.md`](../../plan/wireframes/customer-app.md). Màn phía nhân viên (Cài đặt › App khách hàng, "Gửi link app", gói liệu trình trong hồ sơ khách, chỉ số buổi + đánh dấu nội bộ, kênh App trong hộp chat): [`docs/plan/wireframes/customer-app-staff.md`](../../plan/wireframes/customer-app-staff.md); các màn này theo demo nhân viên `docs/design/demo/` và khung `app-shell.md`, không theo mẫu này.
