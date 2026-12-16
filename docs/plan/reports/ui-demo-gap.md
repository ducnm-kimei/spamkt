# Đối chiếu giao diện: demo đã duyệt và `apps/web`

Cập nhật: 2026-11-08 · Demo: `docs/design/demo/` (artifact https://claude.ai/artifact/TNHnGnWarhmns5v7gC5DPQ, chủ dự án duyệt làm chuẩn thiết kế 07/11) · Sản phẩm: `apps/web` trên `dev` tại `be358a2` (hết S2, S3 chưa bắt đầu code) · Việc kéo theo: `docs/plan/tasks/S3.md` S3-00a…S3-00d, câu hỏi Q-29…Q-35.

## 0. Cách đọc

- **Demo quyết định cách trình bày** (màu, chữ, bo góc, khoảng cách, khung app, bố cục màn, câu chữ). **Nghiệp vụ không lấy từ demo**: quyền, phạm vi, trạng thái, dữ liệu theo `CLAUDE.md` (bất biến) > user story > wireframe. Demo kiểm quyền ở trình duyệt theo "vai trò demo"; sản phẩm kiểm ở server, giao diện chỉ ẩn/hiện để hiển thị.
- Mỗi khác biệt được xếp loại:
  - **(A)** màn đã làm ở S1/S2 phải sửa cho khớp demo → task S3-00a…S3-00e;
  - **(B)** màn tương lai: wireframe/task phải dẫn trang demo làm chuẩn hình ảnh;
  - **(C)** demo có nhưng ngoài phạm vi Phase 1 hoặc trái bất biến/brief → **không áp dụng**, chờ chủ dự án nếu muốn đổi.
- Đường dẫn demo viết tắt `demo/…` = `docs/design/demo/src/…`; sản phẩm viết tắt `web/…` = `apps/web/…`.

## 1. Tóm tắt

**Khác biệt lớn nhất (A):**

1. Khung app: sản phẩm là thanh menu ngang trên cùng rộng tối đa 1024 px (`web/components/app/app-shell.tsx`), không sidebar, không điều hướng dưới trên mobile. Demo: sidebar trái 236 px có logo, thẻ chọn cơ sở, menu có icon + số đếm, hồ sơ người dùng ở đáy; topbar 76 px có tìm kiếm, chế độ sáng/tối, chuông, avatar; mobile có thanh điều hướng dưới + "Thêm" mở bottom sheet (`demo/main.tsx` `Layout`).
2. Token: sản phẩm có 7 token màu; demo có 21 (thêm `brand-soft`, `brand-deep`, `success/-soft`, `warning/-soft`, `danger/-soft`, `lilac`, `peach`, `hero`, `shadow`, `overlay`) và chế độ sáng/tối chọn tay (Sáng / Tối / Theo hệ thống) chứ không chỉ theo hệ thống.
3. Hình khối: sản phẩm bo 6–8 px, nút cao 40 px, không bóng; demo bo thẻ 14 px, nút/ô nhập 9 px, cao tối thiểu 44 px, thẻ có bóng nhẹ, hộp thoại thành bottom sheet trên mobile.
4. Hộp chat: sản phẩm 2 cột + panel 288 px chỉ ≥ 1024 px, dòng hội thoại không avatar, tin của spa nền `brand/10`; demo khung bo 14 px, lưới `290 | 1fr | 244` theo 4 điểm gãy, avatar chữ cái, bong bóng bất đối xứng, dải trạng thái hàng đợi, màn chào khi chưa chọn hội thoại, panel khách có avatar/nhãn/người phụ trách/ghi chú.
5. Nhóm menu: demo gộp "Nhân viên & quyền" (2 tab), đưa "Kết nối Zalo" vào tab của Cài đặt, "Nhật ký hoạt động" là mục riêng; sản phẩm có 8 mục rời ("Role và quyền", "Kênh Zalo", "Tài khoản của tôi"…).
6. Đăng nhập: sản phẩm là thẻ 400 px căn giữa; demo chia đôi màn (ảnh thương hiệu + câu chữ serif | form), có nút chế độ sáng/tối.
7. Super Admin: sản phẩm dùng cùng khung menu ngang; demo có đầu trang riêng "spamkt NỀN TẢNG", dải cam kết "Super Admin không xem được khách hàng, tin nhắn…", thẻ số liệu, bảng tenant kiểu demo.

**Không áp dụng (C):** bán sản phẩm / thu tiền / màn kho, doanh thu và tổng chi tiêu, đổi vai trò demo và dữ liệu giả, kiểm quyền ở trình duyệt, hạn mức gửi viết cứng, xem trước push có nội dung, Super Admin thao tác không xác nhận và thấy tên cơ sở, chữ 8–9 px (mục 9).

**Câu hỏi mới:** Q-29 trang Tổng quan, Q-30 trang Báo cáo, Q-31 câu chữ menu/nhãn, Q-32 màu thương hiệu tenant + `theme-color`, Q-33 trạng thái "Đã xem", Q-34 tìm kiếm toàn cục, Q-35 liệu trình/gói buổi (mục 10).

## 2. Design token

| Hạng mục | Demo (`demo/index.css`, `demo/theme.tsx`, `index.html`) | `apps/web` (`web/app/globals.css`, `web/app/layout.tsx`) | Loại | Việc |
| --- | --- | --- | --- | --- |
| Màu nền, chữ, đường kẻ, brand | `surface 98.5% .006 340`, `surface-raised 100%`, `line 90% .012 340`, `ink 24% .02 330`, `ink-muted 46% .02 330`, `brand 52% .15 350`, `brand-ink 99%`; bản tối tương ứng | **Trùng giá trị** cả sáng lẫn tối | — | giữ |
| Màu phụ | `brand-soft`, `brand-deep`, `success`/`-soft`, `warning`/`-soft`, `danger`/`-soft`, `lilac`, `peach`, `hero`, `shadow` (có alpha), `overlay` (có alpha), mỗi màu có bản tối | không có; trạng thái dùng `brand/10`, `line/50`, chữ `ink` | A | S3-00a thêm token, giữ luật `check:tokens`; `tooling/brand-tokens.mjs` chỉ đọc OKLCH không alpha: hai token có alpha (`shadow`, `overlay`) không đưa vào bộ sinh hex (chỉ dùng trong CSS) |
| Chế độ tối | `prefers-color-scheme` **và** chọn tay: `data-app-theme="light|dark"` trên `<html>`, lưu `localStorage`; công tắc ở topbar, trang đăng nhập và Cài đặt → Giao diện ("Sáng / Tối / Theo hệ thống") | chỉ theo hệ thống (`@media (prefers-color-scheme: dark) :root {…}`), `color-scheme: light dark` | A | S3-00a: thuộc tính `data-theme` + khối tối thứ hai, script chặn nháy màu trước khi vẽ; `brand-tokens.mjs` vẫn đọc khối media; lựa chọn là tiện ích theo thiết bị (`localStorage`, bọc try/catch), không gửi server |
| `theme-color`, manifest | `#963b67` (≈ `oklch(49% .131 353)`, viết tay, một giá trị cho cả hai chế độ), nền `#fcf9fb` | sinh từ token: sáng `#a53c75`, tối `#e181b0`, nền `#fdf9fb` (`web/lib/generated/brand-colors.ts`) | Q-32 | đề xuất giữ sinh từ token (khác demo một chút, một nguồn màu duy nhất) |
| Font | `-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`; tiêu đề lớn trang đăng nhập, dải chào, màn chào hộp chat, trang đặt lịch dùng `Georgia, serif` | `system-ui, …` | A | S3-00a thêm `--font-display` (Georgia, serif hệ thống, không tải font ngoài) |
| Cỡ chữ | gốc 14 px (mobile 13 px); h1 29 px (mobile 25), h2 23, h3 16; chữ phụ 8–11 px | Tailwind mặc định 16 px; h1 `text-2xl`; chữ phụ `text-xs` 12 px | A (một phần C) | lấy thang tiêu đề của demo; **không** lấy chữ < 12 px (mục 9, C-12): chữ phụ, nhãn, badge tối thiểu 12 px |
| Bo góc | thẻ 14 px, ô nhập/nút 9 px, badge 6 px, hộp thoại 18 px (sheet 20 px trên), mục menu 8 px, khung chat 14 px, avatar tròn | `rounded-md` 6 px, `rounded-lg` 8 px | A | S3-00a đặt `--radius-*` |
| Khoảng cách | nội dung `32px 34px`, tối đa 1720 px; thẻ đệm 22 px, lưới cách 22 px; mobile `24px 18px` + chừa 105 px cho thanh dưới | `max-w-5xl px-4 py-6`, thẻ `py-5 px-5` | A | S3-00b |
| Vùng bấm | nút, ô nhập, mục menu tối thiểu 43–44 px | nút 40 px (`h-10`), nhỏ 36 px | A | S3-00a nâng lên 44 px |
| Bóng | thẻ `0 3px 8px shadow`, hộp thoại/toast `0 12–20px 50–80px shadow` | không | A | S3-00a |
| Focus | viền 3 px `brand`, cách 3 px | viền 2 px `brand`, cách 2 px | A | lấy 3 px |
| Chuyển động | hộp thoại trượt lên 0,2 s; `prefers-reduced-motion` tắt chuyển động | không | A | S3-00a, tôn trọng reduced-motion |
| Icon | `lucide-react` (Flower2 làm logo, icon mỗi mục menu, nút chỉ icon) | không có thư viện icon (ký tự `ⓘ`, `⚠`, `✓`) | A | S3-00a thêm `lucide-react` ghim phiên bản (MIT), nút chỉ icon vẫn có `aria-label` |

## 3. Khung app

| Phần | Demo | `apps/web` | Loại | Việc |
| --- | --- | --- | --- | --- |
| PC ≥ 1351 px | sidebar cố định 236 px: logo "spamkt / SPA MARKETING", thẻ chọn cơ sở (chữ lồng tên spa + tên spa + chọn cơ sở, "Tất cả cơ sở" chỉ khi phạm vi cho phép), nhãn "KHÔNG GIAN LÀM VIỆC", menu dọc có icon, số chưa đọc (nền brand) và số lịch chờ duyệt (nền warning), vạch ngăn trước nhóm quản lý, dòng chân, nút hồ sơ (avatar, tên vai trò, đăng xuất) | header ngang: menu chữ, bộ chọn cơ sở, tên, nút "Đăng xuất" | A | S3-00b |
| PC 761–1350 px | sidebar 212 px, lề hẹp hơn | — | A | S3-00b |
| Topbar | cao 76 px, dính trên: ô "Tìm khách hàng, lịch hẹn, hội thoại…" + `⌘ K`, công tắc sáng/tối, chuông (chấm khi có tin chưa đọc), avatar; (chỉ demo: nhãn "BẢN DEMO", chọn vai trò) | không có | A + Q-34 | S3-00b: công tắc + chỗ chuông (chuông có dữ liệu ở S3-17a); ô tìm theo Q-34 |
| Mobile ≤ 760 px | ẩn sidebar; topbar 65 px + `env(safe-area-inset-top)`; tìm kiếm thu thành icon, mở rộng khi bấm; thanh dưới cố định 70 px + `env(safe-area-inset-bottom)`: Chat, Khách, Lịch, Sản phẩm, Thêm (chấm khi có tin chưa đọc); "Thêm" mở bottom sheet "Không gian làm việc" chứa toàn bộ menu, chọn cơ sở, đăng xuất | menu ngang xuống dòng; không thanh dưới, không safe-area | A | S3-00b: thanh dưới chỉ mục đã có module (S3: Chat, Khách khi S3-18 xong, Thêm; Lịch từ S4); **không** có "Sản phẩm" (C-2) |
| Hộp thoại | `.modal` giữa màn trên PC; ≤ 760 px thành bottom sheet bo trên 20 px, có thanh kéo, nút hành động dính đáy, chừa safe-area; bẫy focus, Esc đóng, trả focus | `<dialog>` giữa màn mọi kích thước, `max-w-md` | A | S3-00a sửa `web/components/ui/dialog.tsx` |
| Toast | góc trên phải, có icon logo, dòng nhỏ "SPAMKT · VỪA XONG" + nội dung; mobile dưới safe-area trên | `web/components/ui/toast.tsx` | A | S3-00a đổi kiểu, giữ `role=status` |
| Đang tải trang | khung xương (dòng tiêu đề + 3 thẻ) khi đổi route | chữ "Đang tải…" | A | S3-00b khung xương |
| Thanh cảnh báo Zalo | thẻ "Lưu ý hôm nay" ở Tổng quan, dòng chuông | thanh `ChannelAlertBar` dưới header mọi trang (US-CH-07) | A | giữ hành vi US-CH-07, đổi kiểu thành `notice` warning dưới topbar |
| Chân trang | "Lavender Spa & Clinic · Được chăm chút bởi spamkt" (PC) | không | A (nhỏ) | S3-00b, chữ từ tên tenant |
| Nút "?" hướng dẫn | nổi góc phải, mở kịch bản demo | không | C-4 | không làm |

## 4. Điều hướng

Thứ tự demo (`demo/main.tsx` `menu`) và cách áp vào sản phẩm. Hiện mục chỉ khi có quyền (hiển thị; API vẫn kiểm) và chỉ khi màn đã có.

| # | Demo | Sản phẩm hiện tại (`web/components/app/nav.ts`) | Quyền hiện mục | Có từ | Loại |
| --- | --- | --- | --- | --- | --- |
| 1 | Tổng quan `/` | "Trang chủ" (trang giới thiệu tĩnh) | mọi người | Q-29 | A + Q-29 |
| 2 | Hộp chat Zalo (số chưa đọc) | "Hộp chat" `/hop-chat` | `chat.view` | S2 | A |
| 3 | Khách hàng | — | `customer.view` | S3-18 | B |
| 4 | Lịch hẹn (số chờ duyệt) | — | `appointment.view` | S4 | B |
| 5 | Lịch làm việc | — | `shift.view` | S5 | B |
| — | *(vạch ngăn)* | | | | |
| 6 | Campaign chăm sóc | — | `campaign.create` / `campaign.approve` | S6 | B |
| 7 | Sản phẩm & kho | — | — | Phase 2 | **C-2** |
| 8 | Nhân viên & quyền (tab "Nhân viên", "Vai trò & quyền") | "Nhân viên" `/nhan-vien` + "Role và quyền" `/vai-tro` (hai mục) | `user.manage` hoặc `role.manage` | S1 | A |
| 9 | Báo cáo | — | `report.view` | Q-30 | B + Q-30 |
| 10 | Nhật ký hoạt động (chỉ Chủ sở hữu) | "Nhật ký thao tác" `/cai-dat/nhat-ky` | `audit.view` | S1 | A |
| 11 | Cài đặt (tab: Thông tin spa, Cơ sở, Kết nối Zalo, Thông báo, Giao diện, Tin mẫu & trường dữ liệu) | "Cài đặt" `/cai-dat` (`tenant.settings`) + "Kênh Zalo" `/cai-dat/kenh-zalo` (`channel.view`) | có ít nhất một tab: Thông tin spa/Cơ sở `tenant.settings`; Kết nối Zalo `channel.view`; Thông báo, Giao diện: mọi người (cài đặt cá nhân) | S1–S3 | A |
| — | nút hồ sơ ở đáy sidebar | "Tài khoản của tôi" `/tai-khoan` (mục menu) | mọi người | S1 | A: chuyển vào menu hồ sơ (avatar), giữ route |

Giữ nguyên các route hiện có (`/cai-dat/kenh-zalo`, `/vai-tro`, `/cai-dat/nhat-ky`…): tab là link tới route, không đổi URL đã phát hành (link trong push/tài liệu vận hành). Tên mục theo Q-31 (đề xuất lấy chữ của demo).

## 5. Từng màn đã có

### 5.1 Đăng nhập, OTP, kích hoạt, đặt lại mật khẩu (`web/components/auth/*`; `demo/main.tsx` `Login`) — A

- Demo: hai cột 1.1fr | 1fr; cột trái nền `hero`: logo, nhãn "VÌ MỌI KHÁCH HÀNG ĐỀU XỨNG ĐÁNG", tiêu đề serif 64 px "Chăm sóc bằng sự thấu hiểu.", hoa trang trí; cột phải: dấu logo, badge "CHÀO MỪNG TRỞ LẠI", tiêu đề "Một ngày rạng rỡ bắt đầu từ đây.", "Đăng nhập để vào không gian <tên spa>.", ô nhập 44 px, nút chính có mũi tên, công tắc sáng/tối góc trên. Mobile: một cột, ẩn câu chữ trái, tiêu đề 34 px.
- Sản phẩm: thẻ 400 px, chữ "Spa Marketing" nhỏ, tiêu đề "Đăng nhập".
- Áp dụng (S3-00b): bố cục, câu chữ chào, công tắc sáng/tối cho cả 4 trang (đăng nhập, OTP, kích hoạt, đặt lại mật khẩu). **Giữ** trường "Số điện thoại hoặc email", bước OTP, thông báo lỗi, "Quên mật khẩu?" theo US-TEN-01…05. Tên spa lấy từ tenant theo host (đã có `lookup_tenant`), không viết cứng. Không lấy: chọn vai trò, mật khẩu điền sẵn, "Dữ liệu giả…", link "Quản trị nền tảng (Super Admin)" (C-4, C-10).

### 5.2 Hộp chat (`web/components/inbox/*`, `web/app/(main)/(app)/hop-chat/layout.tsx`; `demo/pages/Chat.tsx`) — A

| Phần | Demo | Sản phẩm | Việc |
| --- | --- | --- | --- |
| Tiêu đề trang | nhãn "KẾT NỐI VÀ CHĂM SÓC", "Hộp chat Zalo" + badge "N chưa đọc" | không tiêu đề, danh sách sát header | S3-00c (số chưa đọc từ server, trong phạm vi) |
| Lưới | khung bo 14 px, cao `100dvh − 220px` (≥ 530 px); `290 / 1fr / 244`; ≥ 1600: `320 / 1fr / 280`; 761–1350: `255 / 1fr / 215`; 761–1100: 2 cột `260 / 1fr`, ẩn panel; ≤ 760: một cột, chọn hội thoại thì ẩn danh sách, nút quay lại | danh sách 320 px từ `md` (768), panel 288 px từ `lg` (1024), toàn chiều cao, không bo | S3-00c |
| Đầu danh sách | ô tìm có icon "Tìm khách, hội thoại…", tab phân đoạn "Tất cả / Chưa đọc / Của tôi / Chưa gán", lọc "Tất cả nhãn" | tab "Tất cả / Của tôi / Chưa phân công (N)", lọc trạng thái + tài khoản Zalo, không ô tìm | S3-00c đổi kiểu, **giữ** tab theo quyền (`inbox.md` chú thích 3) và lọc trạng thái/tài khoản; "Chưa đọc", lọc nhãn, tìm tên: S3-17a (lọc ở server); tên tab theo Q-31 |
| Dòng hội thoại | avatar chữ cái 42 px, tên đậm, giờ, "Bạn: " khi tin cuối của spa, đoạn tin, "cơ sở · nhãn", số chưa đọc dạng viên, badge "Đã đóng"; đang chọn: nền `brand-soft` + vạch trái 3 px | không avatar; tên, giờ, đoạn tin, số chưa đọc, trạng thái chữ | S3-00c avatar + kiểu chọn + tiền tố "Bạn: "; nhãn khách S3-17a; badge trạng thái theo 4 trạng thái của sản phẩm (Mới, Đang xử lý, Chờ khách, Xong), không dùng "Đã đóng/mở" của demo |
| Chưa chọn hội thoại | màn chào: icon, tiêu đề serif "Mỗi lời hỏi thăm đều có ý nghĩa.", "Chọn một hội thoại để bắt đầu chăm sóc khách hàng.", badge số hội thoại | dòng chữ "Chọn một hội thoại để xem tin nhắn." | S3-00c |
| Đầu hội thoại | cao 73 px, nút quay lại (mobile), avatar, tên, "● Zalo · <cơ sở>", nút đóng/mở, nút "Thông tin khách hàng" | tên, "cơ sở · Zalo <tài khoản>", nút "Xong", nút `ⓘ` dưới `lg` | S3-00c: avatar + icon; **giữ** nút "Xong" (US-INB-08) thay cho đóng/mở |
| Dải hàng đợi | "● Hàng đợi Zalo Q1: N tin · giới hạn 40/giờ · ưu tiên tin trả lời" nền `success-soft` | không | B (S3-17b nếu API trả số tin chờ trong phạm vi); **không** viết cứng hạn mức (C-11, Q-01) |
| Dải ngày, lịch sử | "Hôm nay · Tin nhắn được đồng bộ an toàn" | "Lịch sử chỉ có từ lúc kết nối Zalo", ngày "Thứ Hai 02/11" | S3-00c đổi kiểu dải, giữ câu nhắc của US-INB-02 |
| Bong bóng | khách: nền `surface-raised`, viền `line`, bo `2 14 14 14`; spa: nền `brand-soft`, chữ `brand-deep`, bo `14 2 14 14`; ghi chú nội bộ căn giữa nền `warning-soft`; chân tin chữ nhỏ | khách `surface-raised`; spa `brand/10` viền `brand/30`; bo đều 8 px | S3-00c; ghi chú nội bộ: S3-17b dùng kiểu demo |
| Trạng thái tin gửi | "Đang chờ hàng đợi → Đã gửi → Đã xem", lỗi + "Thử lại" | "⏳ Đang gửi", "✓ Đã gửi", "⚠ Lỗi · Gửi lại", "? Không rõ kết quả · Gửi lại" (US-INB-06) | S3-00c đổi kiểu (icon lucide); **giữ** 4 trạng thái và chữ của sản phẩm; "Đã xem" theo Q-33 |
| Ô soạn | hàng nút: gửi ảnh, "Tin mẫu", "Nội bộ", tạo lịch hẹn; ô trong khung bo có nút gửi icon; dòng "Tin nhắn được gửi qua hàng đợi có giới hạn tốc độ."; placeholder "Gửi một lời quan tâm…" | textarea + nút "Gửi", đếm ký tự, placeholder "Nhập tin nhắn… (Enter gửi, Shift+Enter xuống dòng)" | S3-00c khung + nút gửi icon + dòng phụ; nút "Tin mẫu", "Nội bộ": S3-17b; gửi ảnh: chưa có story (B, sau S3); tạo lịch: S4 |
| Panel khách | căn giữa: ảnh bìa nhạt, avatar, tên, SĐT (che theo quyền), badge nhãn, "Xem hồ sơ khách hàng"; mục "Người phụ trách" (chọn), "Nhãn khách hàng", "Lịch hẹn sắp tới" + "Tạo lịch hẹn", "Ghi chú khách hàng"; mobile: sheet "Thông tin khách hàng" | danh sách `dl`: Tên Zalo, Cơ sở chính, Zalo nhận, SĐT | S3-00c bố cục + avatar với dữ liệu đang có; người phụ trách/nhãn/ghi chú/nút hồ sơ: S3-17c; lịch hẹn: S4 |
| Rỗng / tải / lỗi | `Empty`: hoa, "Một khoảng lặng nhỏ", câu gợi ý | khung xương dòng, câu rỗng của US-INB | S3-00a component `EmptyState`, giữ câu chữ của sản phẩm |

### 5.3 Kênh Zalo + sức khỏe kết nối (`web/components/channel/*`; `demo/pages/Management.tsx` `Settings` tab "Kết nối Zalo", `Dashboard` thẻ "Lưu ý hôm nay") — A

- Demo: tab "Kết nối Zalo" trong Cài đặt; dải "Chỉ Chủ sở hữu được kết nối và quét lại QR Zalo. Mỗi cơ sở có một tài khoản."; lưới 3 thẻ, mỗi cơ sở một thẻ: dấu "Z", badge trạng thái ("Đã kết nối" xanh / "Cần quét lại QR" vàng), tên, cơ sở, bảng nhỏ "Lần dò sống", "Giới hạn giờ", "Giới hạn ngày", "Khách chưa kết bạn", nút "Quét QR lại" / "Kết nối bằng QR"; hộp thoại QR có đếm ngược "Mã hết hạn sau N giây".
- Sản phẩm: trang riêng `/cai-dat/kenh-zalo`, ghi chú vận hành, bảng "Tài khoản Zalo theo cơ sở" + bảng "Sức khỏe kết nối" 7 cột trên PC, thẻ trên mobile, hộp thoại kết nối/QR/quét lại/gỡ, trang hướng dẫn.
- Áp dụng (S3-00d): trang thành tab "Kết nối Zalo" của khung Cài đặt (route giữ nguyên); lưới thẻ theo cơ sở như demo trên mọi kích thước (1/2/3 cột), mỗi thẻ gộp trạng thái + số liệu sức khỏe đang có (nhận cuối, dò sống cuối, rớt 24h, lý do) và nút; ghi chú vận hành thành `notice`; QR trong hộp thoại kiểu demo. **Giữ**: 6 trạng thái và nhãn của ADR 0001, nút "Gỡ", Quản lý chỉ xem không nút (Q-24 (a)), hướng dẫn vận hành. Ba dòng hạn mức chỉ hiện khi server trả giá trị cấu hình (hiện chưa có API; Q-01 còn mở) → không có ở S3-00d (C-11).

### 5.4 Cài đặt (`web/components/settings/*`; `demo/pages/Management.tsx` `Settings`) — A

- Demo: tiêu đề "Cài đặt" + "Thiết lập trải nghiệm phù hợp với spa của bạn."; 6 tab; "Thông tin spa" hai thẻ (thương hiệu: tên, email, múi giờ; gói: "GÓI CHUYÊN NGHIỆP", "3 / 5 cơ sở · N / 30 nhân viên", thanh tiến độ); "Cơ sở" lưới 3 thẻ (địa chỉ, giờ mở cửa, số phòng; "Xem cấu hình cơ sở").
- Sản phẩm: một trang dọc: logo, form tenant (tên, màu thương hiệu, OTP), bảng cơ sở + hạn mức.
- Áp dụng (S3-00d): khung tab (link theo route), "Thông tin spa" và "Cơ sở" theo bố cục thẻ của demo với trường hiện có; hạn mức gói lấy từ `subscription` đã có. Tab "Giao diện" (S3-00a), "Thông báo" (S3-19), "Tin mẫu & trường dữ liệu" (S3-17c, S3-18) thêm khi có. Giờ mở cửa, số phòng: S4 (B). Màu thương hiệu: Q-32.

### 5.5 Nhân viên & quyền (`web/components/staff/*`, `web/components/roles/*`; `demo/pages/Management.tsx` `Staff`) — A

- Demo: nhãn "CÙNG NHAU TẠO NÊN KHÁC BIỆT", "Nhân viên & phân quyền", "Đúng quyền, đúng phạm vi, dữ liệu luôn được bảo vệ.", nút "Mời nhân viên"; tab "Nhân viên" (bảng: avatar + tên, Vai trò, Cơ sở, Trạng thái, Thao tác "Khóa tài khoản / Mở khóa"; mobile thành thẻ có nhãn cột) và "Vai trò & quyền" (dải "Không thể cấp quyền lớn hơn của bạn…", lưới thẻ vai trò "Vai trò hệ thống" / "Bị khóa" / "Vai trò tùy chỉnh", nút "Nhân bản & chỉnh quyền"; trình sửa: ma trận module × (Xem, Thao tác) chọn phạm vi, mục "Quyền nhạy cảm · Tách riêng", dòng đỏ "Quyền kết nối Zalo chỉ dành cho Chủ sở hữu, không thể cấp.").
- Sản phẩm: hai mục menu; danh sách nhân viên có lọc (tìm, cơ sở, role, trạng thái), hạn mức gói, trang chi tiết (role theo cơ sở, phiên, khóa, link kích hoạt); danh sách role dạng bảng, trình sửa ma trận theo **từng quyền** của `permissions.md`.
- Áp dụng (S3-00d): gộp thành một mục hai tab (route giữ); tiêu đề/nhãn/bảng/thẻ mobile/avatar theo demo; danh sách role thành lưới thẻ; trình sửa giữ ma trận theo từng quyền (demo gộp theo module là đơn giản hóa, không đủ cho danh mục quyền và chống leo thang của US-TEN-14…17), chỉ đổi kiểu: nhóm theo module, ô chọn phạm vi, mục quyền nhạy cảm tách riêng, dòng nhắc kết nối Zalo. **Giữ**: nhiều role theo cơ sở (demo chỉ một vai trò, đổi ngay trong bảng: không lấy), xác nhận khi khóa, thu hồi phiên.

### 5.6 Nhật ký (`web/components/audit/*`; `demo/pages/Management.tsx` `AuditLog`) — A

- Demo: "MINH BẠCH TRONG TỪNG THAO TÁC", "Nhật ký hoạt động", "Nhật ký chỉ được ghi nối tiếp, không thể sửa hoặc xóa.", badge số sự kiện; lọc tìm + cơ sở + ngày; bảng Sự kiện (mã rút gọn) · Người thực hiện · Cơ sở · Thời điểm (GMT+7); mobile thẻ.
- Áp dụng (S3-00d): tiêu đề, `notice`, thẻ bọc bảng, thẻ mobile; giữ bộ lọc và cách hiện "đã thay đổi" của sản phẩm (không lộ dữ liệu cá nhân). Tên theo Q-31.

### 5.7 Tài khoản của tôi (`web/components/account/*`) — A

Demo không có màn này (chỉ nút hồ sơ ở đáy sidebar). Giữ trang (đổi mật khẩu, phiên đăng nhập), mở từ menu hồ sơ ở sidebar/sheet "Thêm"; menu hồ sơ ở S3-00b, kiểu thẻ + tiêu đề theo demo ở S3-00d.

### 5.8 Super Admin (`web/components/platform/*`; `demo/pages/Management.tsx` `Admin`) — A

- Demo: đầu trang riêng (logo "spamkt · NỀN TẢNG"), "QUẢN TRỊ NỀN TẢNG", "Không gian Super Admin", "Quản lý tenant, gói cước và sức khỏe hệ thống.", nút "Tạo tenant"; dải khóa "Super Admin không xem được khách hàng, tin nhắn hoặc nhân viên của tenant; không đăng nhập thay người dùng."; 3 thẻ số (Tenant hoạt động, Tổng cơ sở, Sức khỏe Zalo "10/11 phiên ổn định"); bảng tenant (Thương hiệu, Gói / Hạn mức, Cơ sở n/m, Người dùng, Trạng thái, nút); biểu đồ "Tăng trưởng cơ sở"; danh sách "Sức khỏe phiên Zalo toàn hệ thống"; hộp thoại "Tạo tenant mới" (tên, tên miền rút gọn, email chủ sở hữu, gói).
- Sản phẩm: khung menu ngang "Quản trị nền tảng" (Tenant, Kênh Zalo), danh sách tenant, trang tạo, trang chi tiết (tên miền, gói, tạm ngưng/kích hoạt có xác nhận, cấp lại link kích hoạt), tổng quan sức khỏe + chi tiết theo tenant.
- Áp dụng (S3-00e): khung riêng (logo + dải khóa trên mọi trang), thẻ số trên danh sách tenant (chỉ số đếm đã đọc được: tenant theo trạng thái, tổng cơ sở từ `subscriptions`, số phiên theo trạng thái từ `platform_channel_health`), bảng/thẻ theo demo, trang đăng nhập TOTP theo kiểu 5.1. **Giữ** trang chi tiết và hộp xác nhận; không đổi gói/tạm ngưng ngay trong bảng (C-10); sức khỏe không có tên cơ sở (Q-25 (b), C-10). Biểu đồ tăng trưởng: không có story → bỏ (C-10).

### 5.9 Trang chủ (`web/app/(main)/(app)/page.tsx`; `demo/pages/Dashboard.tsx`) — Q-29

Sản phẩm: trang giới thiệu tĩnh còn từ S0 ("Hộp chat Zalo cho chuỗi spa", danh sách tính năng). Demo: "Tổng quan" có lời chào theo tên, dải hero "Mỗi cuộc trò chuyện, một khởi đầu rạng rỡ.", 5 KPI (Tin chưa trả lời, Lịch hẹn hôm nay, Lịch chờ duyệt, Doanh thu dự kiến, Khách hàng mới), biểu đồ 7 ngày, "Lưu ý hôm nay", "Lịch hẹn sắp tới". Chưa có story. Tạm thời (S3-00b): `/` chuyển tới mục đầu tiên người dùng có quyền (Hộp chat nếu có `chat.view`), bỏ trang giới thiệu; Tổng quan làm theo câu trả lời Q-29.

## 6. Component

| Component | Demo (`demo/components/ui/index.tsx`, `index.css`) | `apps/web` (`web/components/ui/*`) | Việc (S3-00a) |
| --- | --- | --- | --- |
| Button | `primary` (nền brand), `secondary` (nền raised + viền), `ghost` (chữ muted, hover `brand-soft`); 44 px, bo 9 px, chữ 600, icon + chữ cách 8 px, nhấn lún 1 px | `default`, `outline`, `ghost`, `link`; 40/36/44 px; bo 6 px | đổi kiểu biến thể (giữ tên prop để không vỡ màn cũ), thêm `secondary` = `outline` |
| Badge | viên bo 6 px, chữ 600, tông `brand` mặc định, `green` / `amber` / `rose` / `light`; demo tự chọn màu theo chữ | không có component (span rải rác) | thêm `Badge` với `tone` tường minh (không đoán theo chữ) |
| Card | bo 14 px, viền, bóng nhẹ, đệm 22 px (mobile 18) | bo 8 px, không bóng | đổi kiểu |
| Bảng | `th` nền `surface`, chữ nhỏ muted; `td` đệm 16/12; ≤ 760 px mỗi dòng thành thẻ, `td[data-label]` hiện nhãn cột | bảng thường + danh sách thẻ riêng ở vài màn (`staff-page.tsx`, `channel/*`) | `Table` hỗ trợ `data-label` và kiểu thẻ mobile, giữ ngữ nghĩa bảng |
| Tabs | gạch chân 2 px brand, chữ đậm khi chọn, cao 44 px | `role=tablist` tự viết trong hộp chat | thêm `Tabs` (route-based cho Cài đặt/Nhân viên, state cho hộp chat), đúng ARIA |
| Ô nhập, chọn | 44 px, bo 9 px, nền raised; `Field` nhãn đậm 12 px trên | `Input` 40 px | đổi kiểu |
| Tìm kiếm | khung có icon kính lúp | ô nhập thường | thêm `SearchBox` |
| Avatar | tròn, chữ cái đầu 2 từ cuối, nền `brand-soft`/`lilac`, viền raised; 42 / 34 px | không có | thêm `Avatar` (không ảnh Zalo ở S3-00) |
| Notice | dải viền + nền `brand-soft`, icon, chữ brand | `p role=note` viền thường | thêm `Notice` (tone info/warning/danger) |
| Empty | icon hoa, "Một khoảng lặng nhỏ", câu gợi ý | dòng chữ muted | thêm `EmptyState`, chữ từng màn giữ theo story |
| Khung xương | khối `line` nhấp nháy | khối `line/60` | thống nhất |
| Tiêu đề trang | `eyebrow` (chữ hoa nhỏ giãn, brand) + h1 + mô tả + nút bên phải; mobile xếp dọc | `h1 text-2xl` | thêm `PageHeading` |
| Hộp thoại / sheet | xem mục 3 | `<dialog>` | xem mục 3 |
| Công tắc | checkbox `accent-color: brand` trong `setting-row` | checkbox thường | thêm kiểu `setting-row` |

## 7. Câu chữ

Chữ của demo dùng làm chuẩn **khi cùng nghĩa**; khác nghĩa thì giữ chữ của story. Bảng chờ Q-31.

| Chỗ | Demo | Sản phẩm | Đề xuất |
| --- | --- | --- | --- |
| Tên sản phẩm | logo "spamkt" + "SPA MARKETING" | "Spa Marketing" (`meta.title`) | logo theo demo; `meta.title` giữ (tên cài PWA) |
| Menu | Tổng quan, Hộp chat Zalo, Khách hàng, Lịch hẹn, Lịch làm việc, Campaign chăm sóc, Nhân viên & quyền, Báo cáo, Nhật ký hoạt động, Cài đặt | Trang chủ, Hộp chat, Role và quyền, Cài đặt, Kênh Zalo, Nhân viên, Tài khoản của tôi, Nhật ký thao tác | theo demo (mục 4) |
| Role | "Vai trò", "Vai trò hệ thống", "Vai trò tùy chỉnh" | "Role", "Hệ thống", "Tùy chỉnh" | "Vai trò" |
| Tab hàng chờ | "Chưa gán" | "Chưa phân công" (US-INB, `permissions.md` §7.1) | Q-31; nghĩa không đổi (hội thoại 1–1 chưa có người phụ trách của cơ sở) |
| Thêm nhân viên | "Mời nhân viên", "Tạo lời mời" | "Thêm nhân viên" | "Mời nhân viên" (đúng luồng link kích hoạt Q-15 (a)) |
| Trạng thái nhân viên | "Đang hoạt động", "Đã khóa" | "Chờ kích hoạt", "Đang làm", "Đã khóa" | "Chờ kích hoạt", "Đang hoạt động", "Đã khóa" |
| Kênh Zalo | tab "Kết nối Zalo", "Quét QR lại", "Kết nối bằng QR", "Cần quét lại QR" | trang "Kênh Zalo", "Kết nối", "Cần quét QR" | tab "Kết nối Zalo"; nhãn 6 trạng thái giữ theo ADR 0001 |
| Nhật ký | "Nhật ký hoạt động" | "Nhật ký thao tác" | "Nhật ký hoạt động" |
| Ô soạn | "Gửi một lời quan tâm…" | "Nhập tin nhắn… (Enter gửi, Shift+Enter xuống dòng)" | placeholder demo, gợi ý phím đưa vào dòng phụ dưới ô (PC) |
| Panel khách | "Thông tin khách hàng", "Xem hồ sơ khách hàng" | "Thông tin khách" | theo demo |
| Lỗi quyền | "Bạn không có quyền truy cập mục này" | "Bạn chưa có quyền truy cập" | giữ chữ sản phẩm (đã có test) hoặc đổi theo Q-31 |
| Câu chữ trang trí | nhãn chữ hoa mỗi trang ("KẾT NỐI VÀ CHĂM SÓC"…), lời chào serif | không | lấy, thay "Lavender" bằng tên tenant |

## 8. Màn tương lai (B): trang demo làm chuẩn hình ảnh

| Trang demo | Màn sản phẩm | Sprint / task | Ghi chú |
| --- | --- | --- | --- |
| `demo/pages/Chat.tsx` (ghi chú nội bộ, tin mẫu, người phụ trách, nhãn, panel) | Hộp chat S3 | S3-17a…c | "Tạo lịch hẹn" từ chat: S4 |
| `demo/pages/Customers.tsx` `Customers`, `CustomerDetail` | danh sách + hồ sơ khách 5 thẻ | S3-18, S3-11, S3-12, S3-13 | bỏ "Tổng chi tiêu", "Mua …" (C-3); "Liệu trình" Q-35; "Xuất CSV" S7 với `customer.export` |
| `demo/pages/Management.tsx` `Settings` tab "Thông báo" | Cài đặt → Thông báo | S3-19 | ô xem trước chỉ chữ chung khi bật riêng tư; khi tắt theo Q-13 (C-7) |
| `Settings` tab "Tin mẫu & trường dữ liệu" | tin mẫu, trường tuỳ biến | S3-17c, S3-18 | quyền theo S3-01/S3-08 |
| `demo/pages/Dashboard.tsx` `Dashboard` | Tổng quan | chưa có (Q-29) | |
| `demo/pages/Appointments.tsx` `Appointments` | lịch ngày theo KTV/phòng, tuần, chờ duyệt, chi tiết + lịch sử trạng thái | S4 | máy trạng thái §8 do server |
| `demo/pages/Booking.tsx` `PublicBooking` | trang đặt lịch công khai (cơ sở → dịch vụ → chuyên viên → giờ → thông tin → chờ duyệt, đếm ngược giữ chỗ 15 phút) | S4 | SSR theo brief §2; khách tự nhập SĐT của mình |
| `demo/pages/Appointments.tsx` `Shifts` | lịch làm việc 7 ngày, nghỉ, khả dụng | S5 | |
| `demo/pages/Campaigns.tsx` | 4 loại campaign, số liệu, drip, trình tạo 6 bước, hàng rào an toàn | S6, S7 | hàng rào hiện chỉ đọc (server áp, không có công tắc; C-13) |
| `demo/pages/Dashboard.tsx` `Reports` | Báo cáo | Q-30 | chỉ phần không cần doanh thu |
| `demo/pages/Inventory.tsx` | — | S8 (Q-74, 01/12/2026) | Giao diện kho làm ở S8-14…S8-17; "Bán sản phẩm" và giá vẫn Phase 2 |

## 9. Không áp dụng (C)

| # | Trong demo | Lý do | Nguồn |
| --- | --- | --- | --- |
| C-1 | "Bán sản phẩm", "Ghi nhận thanh toán & trừ kho", tổng tiền | POS và thanh toán ngoài phạm vi Phase 1 | brief §1, CLAUDE.md "Phạm vi theo phase" |
| C-2 | Màn "Sản phẩm & kho" (sản phẩm, dịch vụ/gói, tồn/lô/hạn dùng, phiếu nhập/xuất/chuyển/kiểm kê, nhà cung cấp), mục "Sản phẩm" ở thanh dưới mobile, cảnh báo "3 sản phẩm dưới mức tối thiểu" | Đã chuyển sang làm ở S8 (Q-74, 01/12/2026): S8-14…S8-17; "Bán sản phẩm" và giá vẫn không làm | `open-questions.md` Q-74, bất biến 9 |
| C-3 | "Tổng chi tiêu" của khách, "Doanh thu dự kiến", báo cáo doanh thu theo dịch vụ/cơ sở/chuyên viên, "Mua <sản phẩm>" trong lịch sử | cần dữ liệu thanh toán/POS; xem Q-29, Q-30 nếu muốn số ước tính | brief §1 |
| C-4 | Chọn "vai trò demo" ở đăng nhập/topbar, mật khẩu điền sẵn, nhãn "BẢN DEMO", "Giả lập tin khách mới", "Đặt lại dữ liệu demo", nút "?" kịch bản demo, chân "Dữ liệu mô phỏng", mã QR giả, ảnh giả | chỉ để trình diễn | `docs/design/README.md` |
| C-5 | Kiểm quyền/phạm vi ở trình duyệt (`canSee`, `canManage`, `phone()` theo vai trò; thông báo "Bạn không có quyền…" sau khi bấm) | quyền và phạm vi kiểm ở server; giao diện chỉ ẩn nút theo `/api/me`, lỗi 403/404 từ API | bất biến 1, 2 |
| C-6 | SĐT đầy đủ theo **vai trò** (Chủ sở hữu, Quản lý); CSV có SĐT | SĐT đầy đủ chỉ khi có `customer.phone.full` (template Quản lý `branch` có sẵn, nhưng do quyền chứ không do tên vai trò); xuất danh sách cần `customer.export` + audit (S7) | bất biến 3, 7 |
| C-7 | Ô xem trước push và toast "Ngọc Anh: Chị muốn đặt lịch chiều mai 🌷" khi tắt riêng tư | nội dung khi tắt riêng tư chưa chốt (Q-13); riêng tư bật mặc định | bất biến 7 |
| C-8 | Đổi nhãn khách, sửa ghi chú khách ngay trong panel cho mọi vai trò, lưu tức thì | cần `customer.edit` và khóa lạc quan `version` (S3-10) | bất biến 2, CLAUDE.md "Lịch hẹn/sửa" |
| C-9 | "Gộp hồ sơ trùng" một chạm từ dải cảnh báo | gộp cần xác nhận, kiểm phạm vi cả hai hồ sơ, audit; không gộp theo Zalo ID giữa hai tài khoản | S3-11, bất biến 5, Q-07 |
| C-10 | Super Admin cùng ứng dụng, link từ trang đăng nhập spa, "Về đăng nhập spa"; đổi gói và tạm ngưng ngay trong bảng không xác nhận; danh sách sức khỏe ghi tên cơ sở ("Lavender · Cầu Giấy"); biểu đồ "Tăng trưởng cơ sở" | Super Admin ở host riêng + TOTP; thao tác vòng đời qua hàm đã duyệt, có xác nhận và audit hai nơi; `platform_channel_health` không có tên cơ sở; biểu đồ không có story | bất biến 1, Q-16, Q-17, Q-25 (b) |
| C-11 | Hạn mức viết cứng "giới hạn 40/giờ", "300 tin / ngày", "10 tin / giờ" cho khách chưa kết bạn | hạn mức chưa đo (Q-01); chỉ hiện giá trị cấu hình do server trả | bất biến 6 |
| C-12 | Chữ 7–9 px (chân tin, nhãn, badge, menu sidebar 12 px trở xuống) | khó đọc trên điện thoại; chữ tối thiểu 12 px, nội dung tin ≥ 14 px | DoD §7 (truy cập được), skill `accessibility` |
| C-13 | Hàng rào an toàn campaign hiện dạng công tắc (bấm thì báo "không thể tắt") | quy tắc bảo vệ áp ở server, không có công tắc; hiện dạng danh sách chỉ đọc | bất biến 6 |
| C-14 | "Đã xem" trên tin gửi | spike thấy sự kiện đã xem (`REPORT.md` mục 10) nhưng gateway/ERD/story chưa có; S3 không hiện, xem Q-33 | bất biến 4, 5 |

## 10. Câu hỏi cho chủ dự án

Ghi ở `docs/plan/open-questions.md`: **Q-29** trang Tổng quan (phạm vi KPI, sprint); **Q-30** trang Báo cáo Phase 1; **Q-31** câu chữ menu và nhãn theo demo; **Q-32** màu thương hiệu tenant và `theme-color`; **Q-33** trạng thái "Đã xem"; **Q-34** tìm kiếm toàn cục ở topbar; **Q-35** liệu trình / gói nhiều buổi. Không câu nào chặn S3-00a…S3-00e: phần phụ thuộc làm theo đề xuất an toàn ghi trong từng task.

## 11. Việc đã đưa vào kế hoạch

- `docs/plan/tasks/S3.md`: S3-00a (token, chế độ tối, component nền), S3-00b (khung app + điều hướng PC/mobile + đăng nhập và các trang xác thực), S3-00c (hộp chat), S3-00d (Kết nối Zalo, Cài đặt, Nhân viên & quyền, Nhật ký, Tài khoản), S3-00e (Super Admin); S3-17, S3-18, S3-19 dẫn trang demo; S3-21 thu lại thành vòng soát ảnh cuối.
- `docs/plan/sprint-plan.md`: quy tắc chuẩn hình ảnh S3–S7 và bảng trang demo → sprint.
- `docs/plan/workflow/definition-of-done.md` §7: PR giao diện đính ảnh 1280 px và 390 px so với demo, hoặc ghi lý do lệch.
- `docs/plan/wireframes/`: thêm `app-shell.md`; cập nhật `inbox.md`, `customer-profile.md`, `channel-accounts.md`, `staff.md`, `role-editor.md`, `login.md`, `admin-tenants.md`, `admin-channel-health.md` (dòng "Chuẩn hình ảnh" + khung theo demo).

## 12. S18: màn hoặc hành vi không có trong demo

| Màn/hành vi | Lý do | Quyết định đang áp dụng |
| --- | --- | --- |
| Giờ bắt đầu cụ thể (khách và nhân viên) | yêu cầu chủ dự án 15/12/2026 | Q-85 mặc định (a), chưa xác nhận |
| Cho phép nhân viên đặt trùng, hộp thoại lý do | như trên | Q-84 mặc định (b): công khai luôn chống trùng; chưa xác nhận |
| Thêm/loại khách chọn tay trong segment | như trên | Q-86 mặc định (a), chưa xác nhận |
| Cài đặt đặt lịch dạng accordion, ô "Ai làm dịch vụ nào" 2 cột | như trên | chỉ trình bày |
| Agenda lịch trên mobile | như trên | chỉ trình bày |

Đây không phải mục (C): mục (C) là thứ demo có nhưng sản phẩm không áp dụng.
