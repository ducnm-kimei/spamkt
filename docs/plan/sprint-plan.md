# Kế hoạch sprint Phase 1

Brief: §1, §14 · Trạng thái: nháp · Cập nhật: 2026-11-08 (chuẩn hình ảnh theo demo), 2026-11-14 (S4), 2026-11-24 (S6), 2026-11-26 (S7), 2026-11-27 (đóng S6), 2026-12-01 (thêm S8 kho; sprint Hoàn thiện đổi số thành S9)

Code do Claude + Codex thực hiện tự động theo `docs/plan/workflow/agent-workflow.md`; chủ dự án duyệt PR và điều khiển từ app Claude. **Sprint là nhóm task theo thứ tự**, chạy bằng `make cook T=<sprint>`; task chi tiết của từng sprint ở `docs/plan/tasks/<sprint>.md` (S0 đã có). Mốc thời gian thật phụ thuộc tốc độ duyệt PR nhạy cảm và PoC với spa thật.

Story ID cấp theo skill `user-story` (S1…S8 đã có; S9 cấp khi viết story); bảng dưới dùng mã module.

| Sprint | Giai đoạn brief §14 | Mục tiêu demo được | Module | Phụ thuộc |
| --- | --- | --- | --- | --- |
| S0 | 0. PoC zca + nền tảng | Stack Docker, RLS, mã hóa, audit/outbox, BullMQ, phân giải tenant; Zalo gateway từ spike đã kiểm chứng ở workshopman-crm (`docs/research/zca-spike`); khung PWA + Web Push theo mẫu đã chạy ở WSM (`docs/research/web-push-wsm`) | — | — |
| S1 | 1. Nền tảng | Đăng nhập (mật khẩu, OTP tuỳ chọn mặc định tắt, refresh token, đăng xuất từ xa), tenant + cơ sở, user nhiều cơ sở, RBAC + custom role, Super Admin tạo tenant + gói theo số cơ sở. Story: US-TEN-01…18, US-AUD-01…04, US-ADM-01…06; task: `tasks/S1.md` (23 task, chờ duyệt) | TEN, AUD, ADM | S0; Q-14, Q-15, Q-16, Q-17, P-01, P-02 chặn một số task |
| S2 | 2. Chat + CRM | Super Admin xem sức khỏe phiên Zalo toàn nền tảng (US-ADM-07); kết nối Zalo (chỉ Chủ sở hữu, QR, cookie mã hóa), luồng tin vào bền + chống trùng, hộp chat realtime, gửi tin qua hàng đợi theo tài khoản, bảng sức khỏe kết nối. Story: US-CH-01…07, US-INB-01…08, US-ADM-07; task: `tasks/S2.md` (20 task, chờ duyệt) | CH, INB | S1, spike S0-10; Q-21, Q-22, Q-23, Q-24, Q-25 chặn một số task |
| S3 | 2. Chat + CRM | Chỉ định/chuyển hội thoại, ghi chú nội bộ, @mention, quick reply, SLA; Web Push theo quyền; hồ sơ khách + identities + gộp trùng, timeline, che SĐT, dữ liệu da/sức khỏe + consent; người có `chat.view` ở `branch`/`all` cũng được tự gán khi nhắn trả lời đầu tiên và nhận push khách lạ như người có `chat.queue` (chủ dự án 02/11); mở đầu bằng S3-00a…S3-00e đưa giao diện S1/S2 về demo đã duyệt (token, chế độ tối, khung app PC/mobile, hộp chat, Cài đặt/Kết nối Zalo/Nhân viên, Super Admin), sau cùng S3-21 soát ảnh so với demo. Story: US-INB-09…17, US-PUSH-01…09, US-CUS-01…11; task: `tasks/S3.md` (26 task) | INB, PUSH, CUS | S2 (S2-21), S0-11; Q-06, Q-07, Q-10, Q-13, Q-28 chặn một phần; Q-29…Q-35 không chặn |
| S4 | 3. Đặt lịch + ca làm | Dịch vụ, phòng/giường, giờ mở cửa, kỹ năng tối thiểu (nhân viên làm được dịch vụ nào), link đặt lịch có token (trang công khai, rate limit), giữ chỗ 15 phút, duyệt/đề xuất/từ chối, máy trạng thái lịch hẹn + trạng thái tại spa, tin Zalo tự động qua hàng đợi, push theo quyền, trang Lịch hẹn. Quyền mới `booking.settings` (Q-40). Khả dụng trước S5 chưa trừ ca làm; Chủ sở hữu bật trang công khai sớm được (Q-44 (a)). Story: US-BKG-01…18; task: `tasks/S4.md` (17 task) | BKG | S3 (S3-20); Q-37…Q-44 đã chốt 14/11; link chung (Q-38 (a)) để sau; liệu trình (Q-35) còn mở |
| S5 | 3. Đặt lịch + ca làm | Mẫu ca, xếp ca, nghỉ/đổi ca (đổi ca của chính mình, Q-45), kỹ năng trên lưới (dữ liệu kỹ năng có từ S4), lưới lịch kéo-thả, khả dụng trừ ca/nghỉ (cờ `use_shifts` theo cơ sở), nhắc lịch 24h/2h, "Đã nhận", "lịch của tôi hôm nay", Tổng quan rút gọn (Q-29 (a)), Báo cáo (Q-30 (a)). Story: US-SHF-01…12, US-BKG-19…21; task: `tasks/S5.md` (17 task) | SHF, BKG | S4; Q-45…Q-48 chọn theo đề xuất 20/11; tự nhận lịch chưa gán (Q-46) hoãn |
| S6 | 4. Campaign | Segment động, broadcast (một cơ sở + một Zalo, duyệt tuỳ chọn), quy tắc bảo vệ kiểm ở server hai lần (khung giờ, tần suất, opt-out "dừng", bỏ hội thoại mở / liên hệ 24h, chỉ khách có hội thoại trên Zalo gửi, hạn mức chưa kết bạn), mọi tin qua `send-<id>` ưu tiên thấp nhất, tự tạm dừng (lỗi vượt ngưỡng, kênh rớt, tenant tạm ngưng); campaign bật theo gói, tắt cho spa thật tới khi có số đo Q-01. Story: US-CMP-01…16; task: `tasks/S6.md` (16 task). **Đã đóng 27/11/2026**: 16 task `done` + sửa cổng S6-17 (#1254), cổng sprint xanh trên `3f7dcf7`; việc để sau là issue GitHub; campaign vẫn chưa bật cho spa thật (Q-01) | CMP | S3, S5; Q-01 (số đo) chặn bật cho spa thật, không chặn code; Q-49…Q-57 mở, mặc định theo đề xuất |
| S7 | 4. Campaign | Campaign theo sự kiện (lịch hoàn thành, sinh nhật, khách mới) + drip + tái kích hoạt trên cùng máy trạng thái, quy tắc bảo vệ và hàng đợi của S6 (lượt người nhận idempotent, bộ lập lịch hằng ngày theo campaign, ngày kết thúc), báo cáo (gửi, lỗi, trả lời, lịch phát sinh qua `booking_links.campaign_id`), import/export Excel khách (`customer.import` mới, SĐT che trong file), campaign trên timeline khách, số liệu pilot cho cổng giai đoạn 4. Story: US-CMP-17…28, US-CUS-12…14; task: `tasks/S7.md` (21 task; US-CMP-26 ảnh và US-CMP-27 kết bạn/`findUser` ở mục Hoãn, chờ PoC). Kế hoạch 26/11 chờ chủ dự án merge, chưa mở luồng code | CMP, CUS | S6 (S7-03 cần S6-15 `done` + cổng sprint S6 xanh; web cần S6-13, S6-16); Q-58…Q-70 chốt theo đề xuất (26/11); code chạy `cook2-xc` model `gpt-6.1-sol`, Claude lập kế hoạch và review; Q-49, Q-50, Q-56 chờ PoC; Q-01 chặn bật cho spa thật, không chặn code; Q-68 cổng giai đoạn 4 do chủ dự án xác nhận |
| S8 | 5. Hoàn thiện (phần kho làm sớm) | Kho Phase 1 (brief §11): bảng dữ liệu (sản phẩm, quy đổi đơn vị, kho, nhà cung cấp, đơn đặt hàng, sổ kho append-only, tồn, định mức dịch vụ), quyền `inventory.*` bật theo gói, API khung, điểm nối `appointment.completed`; **không giao diện**, không bán hàng, tự xuất kho để Phase 2. Story: US-INV-01…09; task: `tasks/S8.md` (10 task). Chủ dự án yêu cầu 01/12/2026 chạy **song song** trong khi chờ S7 (rủi ro và cách giảm ở đầu file task) | INV | S4 (dịch vụ, `appointment.completed`; nền tảng S1); không phụ thuộc S7; Q-71…Q-73 mở, mặc định theo đề xuất |
| S9 | 5. Hoàn thiện | Kiểm thử tải chat, bảo mật, onboarding cài PWA, tài liệu vận hành, go-live 3–5 spa (trước 01/12/2026 đánh số S8) | tất cả | S7, S8 |

**Cổng qua giai đoạn (§14):** S0 — spike chạy ổn 7 ngày với 1 spa thật, không mất tin; S1 — kiểm thử phân quyền đạt (task S1-22 xanh + chủ dự án xác nhận báo cáo); S3 — spa pilot dùng chat hằng ngày; S5 — không trùng lịch trong pilot; S7 — không tài khoản pilot nào bị hạn chế.

**Rủi ro chung:** zca-js bị chặn/đổi giao thức (§3); push iOS phụ thuộc nhân viên cài PWA đúng; Chrome có thể đánh dấu thông báo là rác mà server không biết (`web-push-wsm/REPORT.md` §2.4); danh mục quyền phình to nếu không chốt sớm; hạn mức gửi cho khách chưa kết bạn chưa đo.

**Backlog Phase 2:** app React Native (nhân viên + khách hàng), FCM/APNs, kho đầy đủ, Zalo OA/ZNS, A/B test, check-in ca, tích điểm, thanh toán.

## Chuẩn hình ảnh: demo đã duyệt

**Quy tắc (chủ dự án, 08/11/2026):** mọi task có giao diện từ S3 tới S7 (và S9) dùng `docs/design/demo/` làm chuẩn hình ảnh: task ghi trang demo tương ứng trong **Tham chiếu**, wireframe vẽ trong khung `wireframes/app-shell.md`, PR đính ảnh 1280 px và 390 px cạnh demo (`workflow/definition-of-done.md` §7). Demo chỉ quyết định cách trình bày; quyền, phạm vi, trạng thái và dữ liệu theo bất biến `CLAUDE.md` và user story. Mục (C) của `reports/ui-demo-gap.md` không làm. Khi viết story/task cho S4+ (skill `sprint-plan`, `user-story`, `wireframe`), đối chiếu trang demo trước và ghi chỗ khác vào `open-questions.md` thay vì tự chọn.

| Trang demo (`docs/design/demo/src/`; màn ở `pages/`) | Màn sản phẩm | Sprint |
| --- | --- | --- |
| `main.tsx` (`Layout`, `Login`), `index.css`, `theme.tsx` | khung app, token, chế độ tối, đăng nhập | S3 (S3-00a, S3-00b) |
| `Chat.tsx` | hộp chat | S3 (S3-00c, S3-17) |
| `Customers.tsx` | danh sách + hồ sơ khách | S3 (S3-18); xuất CSV S7 |
| `Management.tsx` (`Settings`, `Staff`, `AuditLog`) | Cài đặt (tab), Kết nối Zalo, Nhân viên & quyền, Nhật ký | S3 (S3-00d, S3-17c, S3-19) |
| `Management.tsx` (`Admin`) | Super Admin | S3 (S3-00e) |
| `Booking.tsx` (`PublicBooking`, `AppointmentForm`) | trang đặt lịch công khai, tạo lịch từ chat/hồ sơ | S4 |
| `Appointments.tsx` (`Appointments`) | lịch hẹn ngày/tuần, chờ duyệt, chi tiết | S4 |
| `Appointments.tsx` (`Shifts`) | lịch làm việc, ca, nghỉ | S5 |
| `Campaigns.tsx` | campaign: broadcast, theo sự kiện, drip, tái kích hoạt, trình tạo, hàng rào (chỉ đọc) | S6 (danh sách, chi tiết, trình tạo broadcast, segment: S6-12, S6-13), S7 (sự kiện, drip, tái kích hoạt, số liệu phản hồi/đặt lịch) |
| `Dashboard.tsx` (`Dashboard`) | Tổng quan | S5 (S5-15, bản rút gọn, Q-29) |
| `Dashboard.tsx` (`Reports`) | Báo cáo | S5 (S5-15, bản rút gọn, Q-30), báo cáo phản hồi (S3-16), campaign (S7) |
| `Inventory.tsx` | sản phẩm & kho, bán hàng | không làm giao diện Phase 1: S8 chỉ schema + API skeleton (brief §11); bán hàng/thu tiền Phase 2 |
