# Nhiệm vụ: dựng bản DEMO bán hàng cho spamkt (Spa Marketing)

Bạn đang ở thư mục `demo/` của repo spamkt. Hãy viết một **ứng dụng demo front-end hoàn chỉnh, chạy hoàn toàn bằng dữ liệu giả (mock, không backend, không gọi mạng)** để chủ dự án đi demo cho khách hàng (chủ chuỗi spa). Demo phải đẹp, chuyên nghiệp, bấm được mọi luồng chính, dùng tốt trên **PC (≥1280px)** và **điện thoại (375–430px)**.

## Đọc trước (chỉ đọc, KHÔNG sửa gì ngoài `demo/`)

- `../docs/brief/brief-spa-marketing-2026-10-17.md` — nguồn chuẩn về tính năng (§1–§14).
- `../CLAUDE.md` — bất biến nghiệp vụ (phân quyền có phạm vi, SĐT che, dữ liệu da/sức khỏe, campaign guardrails, tồn kho = sổ cái).
- `../docs/plan/permissions.md`, `../docs/plan/user-stories/*.md`, `../docs/plan/wireframes/*.md` — dùng để giao diện khớp kế hoạch.
- `../apps/web/app/globals.css` — tông màu thương hiệu (hồng/mận OKLCH). Dùng lại các token này.

## Ràng buộc kỹ thuật

- Đã có sẵn: `package.json`, `vite.config.ts`, `tsconfig.json`, `node_modules` (Vite 6, React 18, TypeScript, Tailwind v4 qua `@tailwindcss/vite`, `react-router-dom` 6, `lucide-react`, `recharts`). **Không thêm dependency mới, không chạy npm install** (không có mạng).
- Tạo `index.html`, `src/main.tsx`, `src/index.css` (`@import 'tailwindcss';` + `@theme` với token màu), và toàn bộ mã trong `src/`.
- Dùng `HashRouter` (để mở được trên mọi hosting tĩnh).
- Kiểm tra bằng `node node_modules/typescript/bin/tsc -p tsconfig.json` — phải 0 lỗi. (Không chạy `vite build` được trên máy này vì binary Linux; chủ dự án sẽ build trong Docker.)
- Toàn bộ chữ hiển thị **tiếng Việt có dấu**; code/tên biến tiếng Anh. Tiền tệ VND (`1.250.000 ₫`), giờ hiển thị `Asia/Ho_Chi_Minh`, định dạng ngày `dd/MM/yyyy`.
- State dùng React context + `useReducer`, lưu `localStorage` (bọc try/catch) để thao tác demo giữ khi tải lại; có nút **"Đặt lại dữ liệu demo"** trong Cài đặt.
- Hỗ trợ dark mode theo hệ thống. Không dùng font tải từ mạng, không ảnh từ mạng (avatar = chữ cái đầu + màu; ảnh trước/sau = khối gradient có nhãn).
- Cấu trúc gợi ý: `src/data/` (seed mock), `src/store/`, `src/components/ui/` (Button, Badge, Card, Modal/Sheet, Tabs, Table, Input, Select, Toggle, Toast, EmptyState, Avatar), `src/layouts/`, `src/pages/<module>/`.

## Bố cục responsive

- **PC:** sidebar trái (logo "spamkt", chọn cơ sở, menu module có badge số tin chưa đọc / lịch chờ duyệt), topbar (tìm kiếm toàn cục, chuông thông báo, chuyển vai trò demo, avatar). Hộp chat dạng 3 cột (danh sách hội thoại | khung chat | hồ sơ khách).
- **Mobile:** thanh điều hướng dưới cùng 5 mục (Chat, Khách, Lịch, Sản phẩm, Thêm), màn hình chat toàn màn hình với nút quay lại, form và bảng chuyển thành thẻ (card list), modal chuyển thành bottom sheet. Không có thanh cuộn ngang. Vùng chạm ≥ 44px. Tôn trọng `safe-area-inset`.
- Thêm `public/manifest.webmanifest` + icon SVG để "Thêm vào màn hình chính" trên điện thoại trông như app.

## Dữ liệu mock (giàu, thực tế, Việt Nam)

- Tenant: **"Lavender Spa & Clinic"**, 3 cơ sở: Quận 1 (TP.HCM), Quận 7 (TP.HCM), Cầu Giấy (Hà Nội). Mỗi cơ sở 1 tài khoản Zalo (1 cái đang "Cần quét lại QR" để demo sức khỏe phiên).
- ~12 nhân viên: Chủ sở hữu, Quản lý cơ sở, Lễ tân/Sale, KTV, Bác sỹ da liễu.
- ~60 khách hàng tên Việt, SĐT 09x/03x, tag (VIP, Mới, Liệu trình trị mụn, Sắp hết liệu trình…), nguồn (Zalo, Facebook, Vãng lai, Giới thiệu), tổng chi tiêu, lần đến gần nhất.
- ~25 hội thoại Zalo với lịch sử tin nhắn tự nhiên (hỏi giá, đặt lịch, gửi ảnh da, khiếu nại nhẹ), có tin "gửi từ thiết bị khác".
- Dịch vụ: chăm sóc da, trị mụn, triệt lông, gội đầu dưỡng sinh, massage body, peel da, laser… (thời lượng, giá, thời gian dọn phòng).
- Sản phẩm bán lẻ & vật tư tiêu hao (serum, kem chống nắng, mặt nạ, tinh dầu, găng tay…), lịch hẹn 2 tuần, ca làm, campaign mẫu, nhật ký audit.

## Vai trò demo (chuyển nhanh ở topbar) — thể hiện phân quyền có phạm vi

Chủ sở hữu (tất cả) / Quản lý cơ sở (phạm vi cơ sở) / Lễ tân–Sale (khách được giao, SĐT bị che `09xx xxx 123`, không xuất danh sách, không xem dữ liệu da) / KTV (chỉ lịch của mình, hội thoại được giao). Menu, nút, dữ liệu danh sách đổi theo vai trò; bấm vào thứ không có quyền hiện thông báo "Bạn không có quyền …". Chỉ Chủ sở hữu thấy nút kết nối/quét lại QR Zalo.

## Các màn hình & luồng bắt buộc

1. **Đăng nhập** (email/mật khẩu điền sẵn, chọn vai trò demo) → vào app. Có trang **Super Admin** riêng (`#/admin`).
2. **Tổng quan (Dashboard):** KPI hôm nay (tin chưa trả lời, lịch hôm nay, lịch chờ duyệt, doanh thu dự kiến, khách mới), biểu đồ (recharts) tin nhắn/lịch hẹn 7 ngày, doanh thu theo dịch vụ, top KTV, cảnh báo (Zalo cần quét lại, sản phẩm sắp hết hàng, campaign tự tạm dừng).
3. **Hộp chat Zalo** (trọng tâm Phase 1): lọc (Tất cả / Chưa đọc / Của tôi / Chưa gán / theo cơ sở / theo tag), tìm kiếm; khung chat có bong bóng, trạng thái gửi (đang chờ hàng đợi → đã gửi → đã xem / lỗi + thử lại), optimistic UI, tin mẫu (quick reply), gửi ảnh (giả), ghi chú nội bộ (màu khác, khách không thấy), gán người phụ trách, gắn tag, đóng/mở hội thoại, nút "Tạo lịch hẹn" từ chat. Panel phải: hồ sơ tóm tắt khách + lịch sắp tới + ghi chú. Nút **"Giả lập tin khách mới"**: một tin đến sau 1–2 giây, hội thoại nhảy lên đầu, hiện **thông báo kiểu Web Push** (toast giống notification điện thoại; nếu bật "chế độ riêng tư" thì chỉ hiện "Bạn có tin nhắn mới"). Hiển thị chỉ báo hàng đợi gửi (ví dụ "Hàng đợi Zalo Q1: 3 tin, giới hạn 40/giờ").
4. **Khách hàng (CRM):** danh sách (bảng trên PC, thẻ trên mobile), lọc theo tag/cơ sở/nguồn/lần đến cuối, tìm kiếm, phân trang; **Hồ sơ khách** với tab: Tổng quan (thông tin, custom field, tag, cơ sở chính, các định danh SĐT/Zalo theo từng tài khoản Zalo), Lịch sử (lịch hẹn, liệu trình, mua hàng), Hội thoại, **Hồ sơ da & sức khỏe** (tình trạng da, dị ứng, chống chỉ định, ghi chú bác sỹ, ảnh trước/sau; cần quyền riêng, hiện banner "Mỗi lần xem được ghi nhật ký", kiểm tra đồng ý của khách), Đồng ý (consents). Có gợi ý **gộp hồ sơ trùng** (cùng SĐT), nút xuất CSV (chỉ khi có quyền `customer.export`, ghi audit).
5. **Đặt lịch:**
   - **Trang đặt lịch công khai** (`#/book/lavender-q1`, giao diện khách hàng, mobile-first, không cần đăng nhập): chọn cơ sở → dịch vụ → KTV (hoặc "Bất kỳ") → ngày/giờ trống → nhập tên + SĐT → xác nhận; hiển thị "giữ chỗ 15 phút" đếm ngược. Lịch tạo ra xuất hiện ở trạng thái **Chờ duyệt** trong app.
   - **Duyệt lịch:** danh sách chờ duyệt với hành động Xác nhận / Đề xuất giờ khác / Từ chối.
   - **Lịch hẹn:** xem ngày (cột theo KTV/phòng) và tuần trên PC, danh sách theo ngày trên mobile; máy trạng thái đầy đủ (Chờ duyệt → Đề xuất giờ khác / Đã xác nhận / Từ chối → Đã check-in → Đang làm → Hoàn thành / Đã hủy / Vắng mặt) với lịch sử trạng thái; tạo/sửa lịch.
6. **Lịch làm việc KTV/bác sỹ:** lưới tuần nhân viên × ngày với ca (sáng/chiều/tối), nghỉ phép, kéo thả không bắt buộc — dùng click để gán ca; hiển thị khả dụng = ca − lịch đã nhận − nghỉ.
7. **Campaign:** danh sách (Broadcast, Theo sự kiện, Drip, Tái kích hoạt) với trạng thái và số liệu (đã gửi, đã xem, phản hồi, đặt lịch, lỗi). Trình tạo campaign nhiều bước: loại → đối tượng (lọc khách, đếm số khách khớp) → nội dung (biến `{ten_khach}`, xem trước bong bóng Zalo) → lịch gửi → **Hàng rào an toàn** (khung giờ cho phép, tần suất tối đa/khách, bỏ qua khách có hội thoại mở hoặc vừa nhắn tay 24h, danh sách không nhận, hạn mức thấp hơn cho khách chưa kết bạn, tự tạm dừng khi tỉ lệ lỗi > ngưỡng) → xác nhận. Drip hiển thị chuỗi bước theo thời gian. Không có chức năng nhập danh sách số lạ.
8. **Sản phẩm & Kho (YÊU CẦU THÊM, làm đầy đủ):**
   - **Danh mục sản phẩm/dịch vụ:** danh sách có ảnh giả, SKU, danh mục, đơn vị, giá bán, giá vốn, trạng thái kinh doanh; tạo/sửa/ẩn sản phẩm; nhóm danh mục; sản phẩm dùng trong dịch vụ (định mức tiêu hao: ví dụ "Peel da" dùng 5ml serum X).
   - **Dịch vụ & gói liệu trình:** giá, thời lượng, thời gian dọn phòng, gói 10 buổi, áp dụng cho cơ sở nào.
   - **Tồn kho theo cơ sở:** số tồn **chỉ tính từ phiếu nhập/xuất** (sổ cái), không có ô sửa tay số tồn; cảnh báo dưới mức tối thiểu; hạn dùng/lô.
   - **Phiếu nhập / xuất / chuyển kho / kiểm kê** (tạo phiếu → tồn cập nhật), lịch sử chuyển động kho của từng sản phẩm.
   - **Bán sản phẩm cho khách** (đơn bán lẻ đơn giản gắn vào hồ sơ khách, trừ kho). Thanh toán chỉ ghi nhận, không online.
   - Nhà cung cấp (danh sách đơn giản).
9. **Nhân viên & Phân quyền:** danh sách nhân viên (vai trò theo từng cơ sở, trạng thái, khóa/mở), mời nhân viên; **trình sửa vai trò**: ma trận module × hành động với chọn phạm vi (Tất cả / Cơ sở / Được giao / Của tôi), quyền nhạy cảm tách riêng và có cảnh báo, vai trò "Chủ sở hữu" bị khóa không sửa; tạo custom role; hiển thị cảnh báo "không thể cấp quyền lớn hơn của bạn".
10. **Báo cáo:** doanh thu theo cơ sở/dịch vụ/KTV, hiệu quả campaign, tỉ lệ vắng mặt, thời gian phản hồi chat trung bình, bán sản phẩm & tồn kho. Bộ lọc khoảng thời gian.
11. **Nhật ký hoạt động (Audit log):** bảng sự kiện (đổi quyền, kết nối Zalo, xem dữ liệu da, xuất danh sách, đăng nhập, đổi campaign, nhập/xuất kho) với người, thời điểm, cơ sở; lọc. Các thao tác demo (xem hồ sơ da, xuất CSV, đổi quyền…) phải tự thêm dòng mới vào đây.
12. **Cài đặt:** thông tin spa, cơ sở (giờ mở cửa, phòng), **kết nối Zalo** (thẻ mỗi cơ sở: trạng thái phiên, lần dò sống cuối, hạn mức gửi tin/giờ/ngày, nút "Quét QR" mở modal với mã QR giả + đếm ngược), thông báo đẩy (bật/tắt, chế độ riêng tư màn hình khóa), mẫu tin nhắn nhanh, trường tùy chỉnh khách hàng, nút đặt lại dữ liệu demo.
13. **Super Admin** (`#/admin`): danh sách tenant, gói cước theo số cơ sở, trạng thái (đang hoạt động/tạm ngưng), sức khỏe phiên Zalo toàn hệ thống, biểu đồ tăng trưởng; không xem được khách/tin nhắn của tenant (ghi chú rõ trên UI).

Thêm một **thanh hướng dẫn demo** nhỏ có thể ẩn (nút "?" nổi) liệt kê kịch bản demo gợi ý 5 phút: giả lập tin → push → trả lời → tạo lịch từ chat → khách đặt qua link → duyệt → hoàn thành → campaign chăm sóc sau dịch vụ → bán sản phẩm trừ kho → xem audit log.

## Chất lượng

- Giao diện nhất quán, sạch, sang (spa cao cấp): bo góc mềm, khoảng trắng rộng, hồng/mận làm màu nhấn, trạng thái có màu ngữ nghĩa (xanh lá/vàng/đỏ/xám) — định nghĩa tất cả màu thành token trong `@theme`.
- Mọi nút đều làm gì đó (thay đổi state, mở modal, hoặc toast). Không có link chết, không có trang trống "đang phát triển".
- Có empty state, loading skeleton ngắn khi chuyển trang dữ liệu lớn, focus ring rõ, `aria-label` cho nút chỉ có icon.
- Cuối cùng viết `demo/README.md` (tiếng Việt): cách chạy (`docker run ... npm run dev`/build), danh sách màn hình, kịch bản demo 5 phút, lưu ý đây là dữ liệu giả.

Làm đến khi `tsc` không còn lỗi. Khi xong, in tóm tắt các file đã tạo và các màn hình.
