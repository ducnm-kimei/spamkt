# Brief dự án Spa Marketing (Web + Mobile)

Cập nhật: 17/10/2026

## 1. Tổng quan dự án

Một nền tảng SaaS giúp chuỗi spa chăm sóc khách hàng qua Zalo: chat tập trung, đặt lịch, quản lý lịch nhân sự và gửi campaign tự động. Trọng tâm là **hộp chat Zalo** — nhận đủ tin nhắn, phân quyền ai được chat với khách nào, và có thông báo đẩy về điện thoại.

**Mục tiêu kinh doanh**

- Không bỏ lỡ tin nhắn khách; thời gian phản hồi đo được theo từng nhân viên.
- Tăng tỉ lệ khách quay lại nhờ chăm sóc sau liệu trình và campaign tự động.
- Chủ spa kiểm soát được dữ liệu khách hàng, không phụ thuộc vào điện thoại cá nhân của nhân viên.
- Bán được cho nhiều spa (multi-tenant), mỗi spa có nhiều cơ sở.

**Phạm vi theo phase**

| Hạng mục | Phase 1 (Web + PWA) | Phase 2 (Mobile app) |
| --- | --- | --- |
| Nền tảng | Web responsive, cài lên màn hình chính dạng PWA (shortcut) | App iOS/Android native, dùng chung backend |
| Đăng nhập, multi-tenant, phân quyền + custom role | Có | Giữ nguyên |
| Chat Zalo (zca) + push notification | Có (Web Push) | Push native (FCM/APNs), ổn định hơn |
| Hồ sơ khách hàng (CRM) | Có | Giữ nguyên |
| Đặt lịch qua link + duyệt | Có | Giữ nguyên |
| Lịch làm việc KTV / bác sỹ | Có | Thêm check-in ca, nhắc lịch |
| Campaign tự động | Có (cơ bản) | Thêm A/B test, báo cáo sâu |
| Quản lý kho | Chỉ thiết kế dữ liệu + API skeleton | Triển khai đầy đủ |

**Ngoài phạm vi Phase 1:** thanh toán online, POS bán hàng, tính hoa hồng, kế toán.

**Phase 2 bổ sung:** app riêng cho khách hàng (đặt lịch, xem lịch sử liệu trình, tích điểm, thanh toán), dùng chung backend và codebase React Native với app nhân viên. Mô hình thu phí: theo số cơ sở.

## 2. Đề xuất ngôn ngữ, platform và kiến trúc

Đề xuất: **TypeScript toàn stack** — Node.js (NestJS) cho backend, Next.js (React) PWA cho web, React Native (Expo) cho Phase 2. Lý do chính: thư viện zca (zca-js) chạy trên Node.js, nên backend cùng ngôn ngữ giúp gọi trực tiếp, không qua lớp trung gian; đồng thời chia sẻ type, validation và logic giữa web, mobile, backend.

| Lớp | Công nghệ đề xuất | Vì sao |
| --- | --- | --- |
| Frontend web | Next.js + React + TypeScript, Tailwind, TanStack Query | SSR nhanh cho trang đặt lịch công khai; SPA mượt cho dashboard |
| PWA / shortcut | Service Worker (Workbox), Web App Manifest, Web Push (VAPID) | Cài lên màn hình chính, nhận push trên Android và iOS 16.4+ |
| Realtime | Socket.IO (WebSocket) + Redis adapter | Tin nhắn hiện tức thì, scale nhiều instance |
| Backend API | NestJS (Node.js 20 LTS), REST + WebSocket | Module hóa rõ (auth, chat, booking…), dễ mở rộng |
| Zalo gateway | Service riêng chạy zca-js, mỗi tài khoản Zalo 1 listener | Cô lập lỗi, restart từng phiên mà không ảnh hưởng API |
| Hàng đợi / job | BullMQ trên Redis | Gửi tin campaign có giới hạn tốc độ, retry, lịch hẹn |
| Database | PostgreSQL 16 + Prisma (hoặc Drizzle) | Quan hệ chặt (role, lịch, kho), Row-Level Security cho tenant |
| Cache / pub-sub | Redis 7 | Session, presence, đếm unread, pub-sub tin nhắn |
| Lưu file | S3-compatible đặt tại Việt Nam (object storage của nhà cung cấp VN hoặc MinIO) | Ảnh, file khách gửi qua Zalo, ảnh trước/sau liệu trình |
| Tìm kiếm | PostgreSQL full-text (Phase 1), Meilisearch khi cần | Tìm khách, tìm tin nhắn |
| Mobile Phase 2 | React Native + Expo, FCM/APNs | Dùng lại 60–70% logic và type từ web |
| Hạ tầng | Docker, cloud đặt tại Việt Nam (Viettel IDC, VNPT, FPT, CMC…), Nginx/Caddy | Độ trễ thấp tới Zalo; dữ liệu khách không ra nước ngoài (xem mục 14) |
| Giám sát | Sentry, Grafana + Prometheus, log tập trung (Loki) | Phát hiện phiên Zalo rớt, lỗi gửi tin |

**Phương án thay thế:** nếu đội ngũ mạnh Go/Java, vẫn nên giữ Zalo gateway bằng Node.js và viết phần còn lại bằng ngôn ngữ đó, giao tiếp qua Redis/queue.

**Tối ưu hiệu năng người dùng**

- Danh sách hội thoại và tin nhắn dùng phân trang cursor + virtual list, chỉ tải 30–50 tin mỗi lần.
- Optimistic UI khi gửi tin; trạng thái đang gửi / đã gửi / lỗi.
- Ảnh qua CDN, tạo thumbnail khi lưu.
- Service Worker cache giao diện để mở PWA dưới 2 giây trên 4G.

## 3. Lưu ý quan trọng về zca

zca-js là thư viện **không chính thức**, giả lập Zalo Web bằng tài khoản Zalo cá nhân. Zalo không hỗ trợ cách dùng này, nên đây là rủi ro lớn nhất của dự án và cần kiến trúc chống chịu ngay từ đầu.

| Rủi ro | Ảnh hưởng | Giảm thiểu |
| --- | --- | --- |
| Tài khoản bị khóa / hạn chế khi gửi nhiều hoặc bất thường | Mất kênh chat của spa | Giới hạn tốc độ gửi theo tài khoản, random độ trễ, hạn mức riêng, thấp hơn cho khách chưa kết bạn; chỉ gửi cho khách có trong CRM, không nhập danh sách số lạ |
| Zalo thay đổi giao thức, thư viện ngừng hoạt động | Chat gián đoạn toàn hệ thống | Tách Zalo gateway sau một interface `MessagingChannel`; pin phiên bản, theo dõi repo, có cảnh báo khi tỉ lệ lỗi tăng |
| Mỗi tài khoản chỉ nên có một phiên web listener; mở Zalo Web/PC nơi khác có thể đá phiên | Bỏ lỡ tin nhắn | Hướng dẫn spa không dùng Zalo Web song song; tự reconnect; đồng bộ lại tin bị lỡ sau khi kết nối lại; cảnh báo quản lý khi phiên rớt |
| Cookie/phiên hết hạn | Ngừng nhận tin | Health-check định kỳ, màn hình quét QR đăng nhập lại, push báo cho chủ sở hữu |
| Pháp lý và điều khoản Zalo; dữ liệu cá nhân (Luật Bảo vệ dữ liệu cá nhân 2025, Nghị định 356/2025) | Rủi ro hợp đồng với khách hàng spa | Điều khoản dịch vụ nêu rõ rủi ro; mã hóa cookie phiên; nhật ký truy cập dữ liệu khách |

**Khuyến nghị:** thiết kế đa kênh ngay từ đầu. Kênh `zalo_personal` (zca) là kênh chính Phase 1; chừa sẵn chỗ cho `zalo_oa` (Zalo Official Account API chính thức, có ZNS cho tin chăm sóc/nhắc lịch) để chuyển campaign sang kênh chính thức khi cần. Nên chạy thử (PoC) zca 2 tuần với 1–2 spa thật trước khi chốt kiến trúc.

## 4. Multi-tenant: chuỗi spa nhiều cơ sở

Mô hình 2 cấp: **Tenant = thương hiệu spa** (đơn vị mua phần mềm), bên trong có nhiều **Branch = cơ sở**. Dữ liệu giữa các tenant cách ly hoàn toàn; giữa các cơ sở trong cùng tenant thì cách ly theo quyền.

- **Cách ly dữ liệu:** dùng chung database, mọi bảng nghiệp vụ có `tenant_id`; bật PostgreSQL Row-Level Security để chặn truy vấn chéo tenant kể cả khi code lỗi. Tenant lớn có thể tách riêng schema/database sau này.
- **Gắn cơ sở:** khách hàng, lịch hẹn, tài khoản Zalo, kho hàng, ca làm đều có `branch_id`. Khách hàng thuộc tenant và có thể được phục vụ ở nhiều cơ sở ("cơ sở chính" + lịch sử tại các cơ sở khác).
- **Nhân viên nhiều cơ sở:** một user có thể được gán role khác nhau ở từng cơ sở (ví dụ Quản lý ở cơ sở A, Sale ở cơ sở B). Giao diện có bộ chọn cơ sở.
- **Cấu hình theo tenant:** logo, màu, tên miền riêng (`tenspa.app.vn`), mẫu form đặt lịch, danh mục dịch vụ, giờ mở cửa từng cơ sở.
- **Quản trị nền tảng (Super Admin):** tạo tenant, gói cước tính phí theo số cơ sở (mỗi cơ sở kèm 1 tài khoản Zalo), giới hạn số user, theo dõi sức khỏe phiên Zalo.

**Quy tắc Zalo giai đoạn này:** mỗi cơ sở kết nối đúng 1 tài khoản Zalo của spa. Chỉ Chủ sở hữu được kết nối, quét QR đăng nhập lại hoặc gỡ tài khoản; nhân viên không thêm Zalo cá nhân. Dữ liệu vẫn thiết kế quan hệ 1–n (cơ sở – tài khoản) và giới hạn số lượng bằng cấu hình, để mở rộng sau không phải đổi schema.

## 5. Phân quyền: 4 role mặc định + custom role

Dùng mô hình **RBAC có phạm vi (scope)**: quyền = `hành động` trên `tài nguyên` trong `phạm vi`. 4 role mặc định là template hệ thống; tenant có thể nhân bản và chỉnh thành role riêng (ví dụ "Lễ tân", "Trưởng KTV", "CSKH online").

**Phạm vi dữ liệu:** `all` (toàn tenant) → `branch` (cơ sở được gán) → `assigned` (chỉ khách/hội thoại được chỉ định) → `own` (chỉ dữ liệu của chính mình).

| Quyền | Chủ sở hữu | Quản lý | Bác sỹ | Sale | KTV |
| --- | --- | --- | --- | --- | --- |
| Xem / nhắn tin khách | Tất cả | Cơ sở được gán | Tất cả khách trong chuỗi (toàn tenant) | Khách được chỉ định | Khách được chỉ định |
| Chỉ định / chuyển hội thoại cho nhân viên | Có | Có (nhân viên dưới quyền) | Không | Không | Không |
| Tạo tài khoản, role, gán quyền | Có | Có, không vượt quyền của mình | Không | Không | Không |
| Kết nối / gỡ tài khoản Zalo | Có | Không (chỉ Chủ sở hữu) | Không | Không | Không |
| Hồ sơ khách hàng | Sửa tất cả | Sửa | Xem + ghi chú chuyên môn | Xem + sửa khách được chỉ định | Xem khách được chỉ định + ghi chú buổi làm |
| Duyệt lịch hẹn | Có | Có | Không (nhận lịch) | Tạo lịch nháp | Không (nhận lịch) |
| Quản lý ca làm | Có | Có | Xem / đăng ký ca của mình | Xem | Xem / đăng ký ca của mình |
| Tạo / duyệt campaign | Có | Có | Không | Không | Không |
| Báo cáo | Toàn chuỗi | Cơ sở | Cá nhân | Cá nhân | Cá nhân |
| Kho hàng (Phase 2) | Có | Có | Xem | Không | Xuất vật tư dùng cho liệu trình |
| Cài đặt tenant, gói cước | Có | Không | Không | Không | Không |

**Quy tắc custom role**

1. Danh mục quyền (permission catalog) do hệ thống định nghĩa dạng `module.action` (ví dụ `chat.send`, `customer.export`, `campaign.approve`), tenant chỉ tích chọn và chọn phạm vi.
2. Người tạo role không thể cấp quyền hoặc phạm vi lớn hơn quyền của chính mình (chống leo thang quyền).
3. Role hệ thống "Chủ sở hữu" không sửa/xóa được; mỗi tenant luôn còn ít nhất 1 chủ sở hữu. Quyền kết nối/gỡ tài khoản Zalo chỉ thuộc Chủ sở hữu, không cấp được cho role khác.
4. Quyền nhạy cảm (xuất danh sách khách, xem số điện thoại đầy đủ, xóa hội thoại) tách riêng, mặc định tắt cho Sale/KTV.
5. Mọi thay đổi quyền ghi audit log (ai, lúc nào, đổi gì).
6. Quyền được cache theo phiên (Redis), xóa cache ngay khi role thay đổi.

**Đăng nhập:** số điện thoại/email + mật khẩu, OTP tuỳ chọn, JWT access ngắn hạn + refresh token, đăng xuất từ xa khi nhân viên nghỉ việc.

## 6. Module chat Zalo + push notification

Mục tiêu số 1 của Phase 1: **không mất tin nhắn nào** và nhân viên được báo trên điện thoại trong vài giây.

**Luồng nhận tin (inbound)**

1. Zalo gateway giữ 1 listener cho mỗi tài khoản Zalo của cơ sở, nhận sự kiện tin nhắn (text, ảnh, file, sticker, voice, link, reaction, thu hồi).
2. Ghi ngay sự kiện thô vào hàng đợi bền (Redis Stream/BullMQ) trước khi xử lý — nếu xử lý lỗi thì không mất.
3. Worker chuẩn hóa, chống trùng bằng `zalo_msg_id` (idempotent), tải media về S3, lưu vào `messages`.
4. Tìm hoặc tạo `customer` + `conversation`; áp quy tắc chỉ định (sale phụ trách, chia vòng tròn, hoặc vào hàng chờ "chưa phân công").
5. Phát realtime qua WebSocket tới những user có quyền xem hội thoại đó.
6. Gửi Web Push tới user có quyền nhưng không đang mở hội thoại.

**Đảm bảo không mất tin**

- Health-check phiên mỗi 30–60 giây; tự reconnect với backoff.
- Sau khi kết nối lại: gọi API lấy lịch sử hội thoại gần đây và đối chiếu để bù tin bị lỡ.
- Tin nhắn gửi từ điện thoại Zalo của spa (ngoài hệ thống) cũng được đồng bộ vào hội thoại (đánh dấu "gửi từ thiết bị khác").
- Bảng "sức khỏe kết nối" cho quản lý: trạng thái từng tài khoản, lần nhận tin cuối, số lần rớt trong 24h.

**Luồng gửi tin (outbound):** API kiểm tra quyền → đưa vào hàng đợi theo tài khoản Zalo (tuần tự, có rate limit) → gateway gửi → cập nhật trạng thái đã gửi/lỗi. Tin chat tay được ưu tiên hơn tin campaign.

**Tính năng hộp chat**

- Hộp thư hợp nhất nhiều tài khoản Zalo, lọc theo cơ sở / người phụ trách / trạng thái (mới, đang xử lý, chờ khách, xong) / nhãn.
- Chỉ định, chuyển hội thoại; ghi chú nội bộ (khách không thấy); @mention đồng nghiệp.
- Tin nhắn mẫu (quick reply) có biến `{ten_khach}`, `{gio_hen}`.
- Panel bên phải: hồ sơ khách, lịch sử liệu trình, lịch hẹn sắp tới, nút "gửi link đặt lịch".
- SLA: cảnh báo khi hội thoại chưa trả lời quá X phút; báo cáo thời gian phản hồi.
- Nhân viên không thấy số điện thoại đầy đủ nếu không có quyền (che `09xx xxx 123`).

**Push notification trên PWA (Phase 1)**

| Nền tảng | Điều kiện nhận push | Ghi chú |
| --- | --- | --- |
| Android (Chrome, Edge, Samsung Internet) | Cho phép thông báo; cài PWA được khuyến nghị | Ổn định, có badge |
| iOS / iPadOS 16.4 trở lên | **Bắt buộc** "Thêm vào Màn hình chính" từ Safari, rồi bấm cho phép trong app | Không nhận push nếu chỉ mở bằng Safari thường |
| Desktop (Chrome, Edge, Safari, Firefox) | Cho phép thông báo | Dùng cho máy lễ tân |

Yêu cầu triển khai push:

- Màn hình onboarding hướng dẫn cài PWA theo từng hệ điều hành; trang kiểm tra "push có hoạt động không".
- Mỗi user có thể có nhiều thiết bị đăng ký; xóa subscription hết hạn khi gửi lỗi 404/410.
- Gộp thông báo theo hội thoại (tag), không hiện nội dung nhạy cảm trên màn hình khóa nếu tenant bật chế độ riêng tư.
- Bấm thông báo mở thẳng đúng hội thoại.
- Cài đặt giờ im lặng theo ca làm.
- Giới hạn Web Push trên iOS (có thể trễ khi máy tiết kiệm pin) là lý do chính để làm app native ở Phase 2.

## 7. Quản lý khách hàng (CRM)

Mỗi khách có một hồ sơ duy nhất trong tenant, tự tạo từ Zalo hoặc form đặt lịch, và gộp trùng theo số điện thoại / Zalo ID.

| Nhóm thông tin | Nội dung |
| --- | --- |
| Cơ bản | Họ tên, số điện thoại, Zalo ID/tên Zalo, ngày sinh, giới tính, địa chỉ, nguồn khách (Zalo, Facebook, giới thiệu…) |
| Phụ trách | Cơ sở chính, sale phụ trách, KTV/bác sỹ quen |
| Phân loại | Nhãn (tag), hạng khách (mới, thân thiết, VIP), giai đoạn (tư vấn, đã đặt, đang liệu trình, ngủ đông) |
| Chăm sóc chuyên môn | Tình trạng da, tiền sử dị ứng, chống chỉ định, ghi chú bác sỹ, ảnh trước/sau |
| Lịch sử | Lịch hẹn, dịch vụ/liệu trình đã làm, số buổi còn lại, hội thoại, campaign đã nhận |
| Tuỳ biến | Trường tự định nghĩa theo tenant (custom fields, lưu JSONB) |

- Timeline hợp nhất: tin nhắn, lịch hẹn, ghi chú, thay đổi trạng thái theo thời gian.
- Thông tin sức khỏe/da là dữ liệu nhạy cảm: phân quyền riêng, ghi log truy cập, lưu đồng ý của khách theo Luật Bảo vệ dữ liệu cá nhân 2025 và Nghị định 356/2025.
- Import khách từ Excel; export chỉ cho role có quyền `customer.export`.
- Phân khúc (segment) động theo bộ lọc để dùng cho campaign.

## 8. Đặt lịch qua link Zalo + duyệt

Nhân viên gửi cho khách một link đặt lịch qua Zalo; khách điền form, chọn giờ; lịch ở trạng thái chờ cho tới khi quản lý duyệt và gán KTV/bác sỹ.

**Luồng**

1. Nhân viên bấm "Gửi link đặt lịch" trong hội thoại → hệ thống tạo link có token gắn với khách + cơ sở (hết hạn sau 7 ngày), gửi qua Zalo.
2. Khách mở link (không cần đăng nhập), thông tin đã có được điền sẵn; chọn cơ sở, dịch vụ, ngày, khung giờ còn trống, KTV/bác sỹ mong muốn (tuỳ chọn), ghi chú.
3. Hệ thống giữ chỗ tạm khung giờ (15 phút) để tránh trùng, tạo lịch trạng thái **Chờ duyệt**, gửi tin xác nhận "đã nhận yêu cầu" qua Zalo.
4. Quản lý nhận push, xem lịch trống của KTV/bác sỹ, chọn: duyệt + gán người làm, đề xuất giờ khác, hoặc từ chối kèm lý do.
5. Khách nhận tin Zalo kết quả; nếu đề xuất giờ khác thì khách bấm xác nhận lại qua link.
6. KTV/bác sỹ được gán nhận push và thấy lịch trong khung làm việc của mình.
7. Nhắc lịch tự động cho khách (ví dụ 24h và 2h trước giờ hẹn).
8. Tại spa: check-in → đang làm → hoàn thành (KTV ghi chú buổi làm) hoặc vắng mặt.

**Trạng thái lịch hẹn**

| Trạng thái | Ý nghĩa | Chuyển tiếp |
| --- | --- | --- |
| Chờ duyệt | Khách vừa gửi form | Đã xác nhận, Đề xuất giờ khác, Từ chối |
| Đề xuất giờ khác | Quản lý đề nghị giờ mới | Đã xác nhận, Đã hủy |
| Đã xác nhận | Đã gán KTV/bác sỹ | Đã check-in, Đã hủy, Vắng mặt |
| Đã check-in | Khách tới spa | Đang làm |
| Đang làm | Đang thực hiện dịch vụ | Hoàn thành |
| Hoàn thành / Đã hủy / Từ chối / Vắng mặt | Kết thúc | Kích hoạt campaign sau dịch vụ nếu có |

**Cấu hình theo cơ sở:** giờ mở cửa, số giường/phòng, thời lượng từng dịch vụ, dịch vụ nào cần bác sỹ, tự duyệt (đã thiết kế sẵn quy tắc: khách quen, khung giờ còn trống, dịch vụ không cần bác sỹ; giai đoạn này mặc định tắt, mọi lịch đều qua quản lý). Quản lý và sale cũng có thể tạo lịch trực tiếp từ hội thoại.

## 9. Lịch làm việc KTV / bác sỹ

Một khung lịch dạng lưới (cột = nhân sự, hàng = khung giờ) cho quản lý thấy ngay ai đang rảnh, ai đang có khách, và kéo-thả để gán lịch.

- **Ca làm:** mẫu ca (sáng, chiều, tối, full), xếp ca theo tuần, lặp lại; nhân viên đăng ký nghỉ/đổi ca → quản lý duyệt.
- **Khả dụng = ca làm − lịch đã nhận − nghỉ − thời gian dọn phòng**; đây là nguồn tính khung giờ trống cho form đặt lịch.
- **Kỹ năng:** gắn dịch vụ mà từng KTV/bác sỹ làm được, để chỉ gợi ý người phù hợp.
- **Tài nguyên:** phòng/giường/máy cũng có lịch riêng, tránh đặt quá sức chứa.
- **Chế độ xem:** ngày / tuần / theo người; trên điện thoại hiển thị danh sách "lịch của tôi hôm nay".
- **Nhận lịch:** KTV/bác sỹ nhận push khi được gán, bấm "đã nhận"; tuỳ cấu hình cho phép tự nhận lịch chưa gán.
- **Theo dõi:** số khách/ca, giờ làm thực tế, tỉ lệ vắng mặt — nền tảng cho tính hoa hồng sau này.
- **Đồng bộ realtime:** hai quản lý cùng sửa lịch không ghi đè nhau (khóa lạc quan theo version).

## 10. Campaign chăm sóc tự động

Chủ sở hữu và quản lý tạo campaign gửi tin Zalo tự động theo phân khúc hoặc theo sự kiện; mọi tin đi qua hàng đợi có giới hạn tốc độ để bảo vệ tài khoản Zalo.

| Loại campaign | Kích hoạt | Ví dụ |
| --- | --- | --- |
| Gửi một lần (broadcast) | Ngày giờ đặt trước | Ưu đãi 20/10 cho khách VIP |
| Theo sự kiện | Lịch hẹn hoàn thành, sinh nhật, khách mới | Hỏi thăm da 1 ngày sau peel |
| Chuỗi nhiều bước (drip) | Vào phân khúc, các bước cách nhau X ngày | Ngày 1 hỏi thăm → ngày 7 nhắc dưỡng → ngày 25 mời buổi tiếp |
| Tái kích hoạt | Không quay lại sau N ngày | Khách 60 ngày chưa đến |

**Các bước tạo campaign:** chọn cơ sở và tài khoản Zalo gửi → chọn phân khúc / sự kiện → soạn nội dung (text, ảnh, link đặt lịch, biến cá nhân hóa) → xem trước → đặt lịch gửi → duyệt (tuỳ chọn: campaign do quản lý tạo cần chủ sở hữu duyệt).

**Quy tắc bảo vệ tài khoản và khách hàng**

- Giới hạn số tin/giờ và tin/ngày cho mỗi tài khoản Zalo (cấu hình được, mặc định thận trọng), độ trễ ngẫu nhiên giữa các tin. Khách chưa kết bạn nhưng có số điện thoại vẫn được gửi, với hạn mức riêng thấp hơn và có thể kèm lời mời kết bạn; khi tích hợp Zalo OA, nhóm này chuyển sang ZNS.
- Chỉ gửi trong khung giờ cho phép (ví dụ 8:00–20:00).
- Tần suất tối đa mỗi khách (ví dụ không quá 2 tin campaign/tuần); khách trả lời "dừng" thì vào danh sách không nhận.
- Bỏ qua khách đang có hội thoại mở hoặc vừa được nhắn tay trong 24h.
- Tự tạm dừng campaign khi tỉ lệ gửi lỗi vượt ngưỡng.
- Khách trả lời tin campaign → vào hộp chat của người phụ trách.

**Báo cáo:** đã gửi, lỗi, tỉ lệ trả lời, số lịch hẹn phát sinh trong 7 ngày sau tin (gắn qua link đặt lịch có mã campaign).

## 11. Thiết kế module kho (chuẩn bị cho Phase 2)

Phase 1 chỉ tạo sẵn bảng dữ liệu, quyền và điểm nối; chưa làm giao diện. Nguyên tắc cốt lõi: **tồn kho = tổng các phiếu nhập/xuất**, không sửa tay số tồn.

| Thực thể | Mô tả |
| --- | --- |
| `product` | Sản phẩm / vật tư: mã, tên, loại (bán lẻ, tiêu hao), đơn vị, quy đổi đơn vị (hộp → ống → ml) |
| `warehouse` | Kho, gắn `branch_id`; mỗi cơ sở có 1+ kho, tenant có thể có kho tổng |
| `supplier` | Nhà cung cấp |
| `purchase_order` + dòng | Đơn đặt hàng: nháp → đã duyệt → nhận một phần → hoàn tất |
| `stock_movement` | Sổ cái kho: nhập, xuất bán, xuất tiêu hao, chuyển kho, kiểm kê, hủy; có số lô + hạn dùng |
| `stock_balance` | Bảng tổng hợp tồn theo kho × sản phẩm × lô, cập nhật từ `stock_movement` |
| `service_bom` | Định mức vật tư cho từng dịch vụ (ví dụ facial = 5ml serum + 1 mặt nạ) |

**Điểm nối với các module khác**

- Lịch hẹn "Hoàn thành" → phát sự kiện `appointment.completed` → module kho (khi bật) tự tạo phiếu xuất tiêu hao theo `service_bom`.
- Cảnh báo tồn thấp và sắp hết hạn → push cho quản lý.
- Quyền `inventory.*` đã có trong danh mục quyền ngay từ Phase 1, bật theo gói cước.
- Sau này mở rộng: bán sản phẩm tại quầy, gói liệu trình, giá vốn FIFO.

## 12. Mô hình dữ liệu chính

Mọi bảng nghiệp vụ có `tenant_id`, `created_at`, `updated_at`; bảng thuộc cơ sở có thêm `branch_id`. Khóa chính dùng UUID v7 (sắp xếp theo thời gian).

| Nhóm | Bảng | Quan hệ chính |
| --- | --- | --- |
| Tổ chức | `tenants`, `branches`, `subscriptions` | tenant 1–n branch |
| Người dùng & quyền | `users`, `roles`, `permissions`, `role_permissions` (kèm scope), `user_branch_roles`, `audit_logs` | user n–n branch qua role |
| Kênh Zalo | `channel_accounts` (loại zalo_personal / zalo_oa, cookie mã hóa, trạng thái), `channel_events_raw` | branch 1–n channel_account |
| Chat | `conversations`, `conversation_assignments`, `messages`, `attachments`, `internal_notes`, `quick_replies` | conversation gắn 1 customer + 1 channel_account |
| Khách hàng | `customers`, `customer_identities` (sđt, Zalo ID), `customer_tags`, `customer_custom_fields`, `consents` | customer 1–n identity |
| Dịch vụ & lịch | `services`, `staff_skills`, `resources` (phòng/giường), `booking_links`, `appointments`, `appointment_status_history` | appointment gắn customer, service, staff, resource |
| Ca làm | `shift_templates`, `shifts`, `time_off_requests` | user 1–n shift |
| Campaign | `segments`, `campaigns`, `campaign_steps`, `campaign_recipients`, `opt_outs` | campaign 1–n step 1–n recipient |
| Thông báo | `push_subscriptions`, `notifications` | user 1–n subscription |
| Kho (Phase 2) | xem mục 11 | |

Bảng `messages` tăng nhanh nhất: partition theo tháng, index `(conversation_id, sent_at desc)`, unique `(channel_account_id, zalo_msg_id)` để chống trùng.

## 13. Yêu cầu phi chức năng

| Hạng mục | Mục tiêu |
| --- | --- |
| Độ trễ tin nhắn | Tin khách gửi hiện trên dashboard < 2 giây (p95); push < 5 giây |
| Độ đầy đủ | 0 tin nhắn mất khi phiên Zalo còn sống; tin bị lỡ lúc rớt phiên được bù sau khi kết nối lại |
| Hiệu năng giao diện | Mở PWA < 2 giây trên 4G; API p95 < 300 ms |
| Sẵn sàng | 99,5% cho API/web (không tính sự cố phía Zalo) |
| Quy mô ban đầu | 50 tenant, 200 cơ sở, 300 tài khoản Zalo, 2.000 user, 1 triệu tin/tháng; scale ngang gateway theo số tài khoản |
| Bảo mật | HTTPS, mã hóa cookie Zalo (AES-256, khóa trong KMS/secret manager), RLS theo tenant, rate limit đăng nhập, audit log |
| Dữ liệu cá nhân | Tuân thủ Luật Bảo vệ dữ liệu cá nhân 2025 và Nghị định 356/2025 (hiệu lực 01/01/2026): đồng ý, quyền xóa dữ liệu khách, dữ liệu da/sức khỏe xử lý như dữ liệu nhạy cảm, server đặt tại Việt Nam |
| Sao lưu | Backup DB hằng ngày + PITR 7 ngày; media trên S3 có versioning |
| Ngôn ngữ / múi giờ | Tiếng Việt mặc định, sẵn i18n; lưu UTC, hiển thị Asia/Ho_Chi_Minh |
| Thiết bị | Ưu tiên mobile-first cho chat và lịch cá nhân; desktop cho quản lý lịch, campaign, báo cáo |

## 14. Lộ trình, rủi ro và câu hỏi mở

Ước tính Phase 1 khoảng 16–18 tuần với đội 2 backend, 2 frontend, 1 QA, 1 PM/BA (bán thời gian), cần xác nhận lại sau PoC.

| Giai đoạn | Thời lượng | Kết quả | Điều kiện qua cổng |
| --- | --- | --- | --- |
| 0. PoC zca | Tuần 1–2 | Nhận/gửi tin, reconnect, bù tin, push PWA trên iPhone + Android | Chạy ổn 7 ngày với 1 spa thật, không mất tin |
| 1. Nền tảng | Tuần 3–5 | Multi-tenant, đăng nhập, RBAC + custom role, quản trị cơ sở/nhân viên | Kiểm thử phân quyền đạt |
| 2. Chat + CRM | Tuần 6–9 | Hộp chat, chỉ định, hồ sơ khách, push | Spa pilot dùng chat hằng ngày |
| 3. Đặt lịch + ca làm | Tuần 10–12 | Link đặt lịch, duyệt, lịch KTV/bác sỹ, nhắc lịch | Không trùng lịch trong pilot |
| 4. Campaign | Tuần 13–15 | Phân khúc, broadcast, theo sự kiện, drip, báo cáo | Không tài khoản pilot nào bị hạn chế |
| 5. Hoàn thiện | Tuần 16–18 | Hiệu năng, bảo mật, schema kho, tài liệu, onboarding | Go-live 3–5 spa |
| Phase 2 | Sau go-live | App React Native, push native, module kho, Zalo OA/ZNS | Theo phản hồi pilot |

**Rủi ro chính:** zca bị chặn hoặc đổi giao thức (xem mục 3); push trên iOS phụ thuộc việc nhân viên cài PWA đúng cách; phạm vi phân quyền tuỳ biến dễ phình to nếu không chốt danh mục quyền sớm.

**Quyết định đã chốt**

| Chủ đề | Quyết định |
| --- | --- |
| Tài khoản Zalo | Mỗi cơ sở 1 Zalo của spa; chỉ Chủ sở hữu được kết nối/gỡ; nhân viên không thêm Zalo cá nhân |
| Phạm vi bác sỹ | Nhắn tin cho mọi khách trong chuỗi |
| Campaign cho khách chưa kết bạn | Vẫn gửi nếu có thông tin, hạn mức riêng thấp hơn; con số cụ thể chốt sau PoC |
| Tự duyệt lịch | Chưa bật; thiết kế sẵn để bật sau |
| Thu phí | Theo số cơ sở |
| Phase 2 | Có app riêng cho khách hàng: đặt lịch, lịch sử liệu trình, tích điểm, thanh toán |
| Nơi đặt server | Đặt tại Việt Nam |

**Câu hỏi mở**

Đã chốt hết. Việc còn lại duy nhất là đo hạn mức gửi cho khách chưa kết bạn trong PoC (tuần 1–2).

Nguồn pháp lý: [Luật Bảo vệ dữ liệu cá nhân 2025](https://luatminhkhue.vn/van-ban/luat-bao-ve-du-lieu-ca-nhan-2025.aspx), [Nghị định 356/2025](https://luatvietan.vn/diem-moi-cua-nghi-dinh-356-2025-so-voi-nghi-dinh-13-2023-ve-huong-dan-bao-ve-du-lieu-ca-nhan.html).
