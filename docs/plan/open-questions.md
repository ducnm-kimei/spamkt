# Câu hỏi mở

Gom từ brief và mục "Câu hỏi mở" của các tài liệu trong `docs/plan/`. Chỉ thêm, không xóa. Khi một câu đã được trả lời, đổi trạng thái và ghi câu trả lời. Cook không tự trả lời các câu này thay chủ dự án.

| ID | Câu hỏi | Ảnh hưởng | Người trả lời | Cần trước | Trạng thái |
| --- | --- | --- | --- | --- | --- |
| Q-01 | Hạn mức gửi an toàn (tin/giờ, tin/ngày mỗi tài khoản), riêng cho khách chưa kết bạn — brief §14 để đo trong PoC. Spike workshopman-crm chưa đo (mục 11), đang dùng mặc định 20 tin/giờ, cách ≥ 5 giây. | `zalo-channel`, cấu hình rate limiter, CMP | Chủ dự án + PoC với spa thật | S6 | Mở |
| Q-02 | Tài khoản Zalo thử nghiệm để chủ dự án chạy thử gateway sau S0-10 (không dùng Zalo thật của spa khi chưa có PoC). | S0-10 | Chủ dự án | S0-10 | **Phần kỹ thuật đã trả lời** bằng spike workshopman-crm 08/10/2026 (`docs/research/zca-spike/REPORT.md`); vẫn cần một tài khoản thử nghiệm để chạy thử bản chuyển sang spamkt |
| Q-03 | Domain gốc cho subdomain SaaS (ví dụ `<slug>.app.vn`)? | S0-09 (chỉ cấu hình), TEN, Caddy production | Chủ dự án | S1 | Mở |
| Q-04 | Nhà cung cấp cloud tại Việt Nam và object storage cụ thể; có KMS không? | `deploy/server`, `KeyProvider` | Chủ dự án | S8 | Mở (S0 dùng master key từ env/secret file) |
| Q-05 | Kênh OTP đăng nhập (SMS brandname, Zalo ZNS hay email) khi bật OTP? | TEN (S1) | Chủ dự án | S1 | Mở |
| Q-06 | Ngưỡng SLA mặc định "chưa trả lời quá X phút" và giờ im lặng mặc định? | INB, PUSH (S3) | Chủ dự án | S3 | Mở |
| Q-07 | Cùng một khách nhắn tới **hai tài khoản Zalo** (hai cơ sở) thì `uid` có giống nhau không? Spike workshopman-crm hoãn mục 7 (cần tài khoản thứ hai); manh mối: `globalId` ≠ `userId`. Quyết định có gộp khách xuyên cơ sở theo Zalo ID hay không. | `CLAUDE.md` bất biến 5, ERD `customer_identities`, CUS | Chủ dự án (cần 2 tài khoản thử nghiệm) | S3 | Mở — tạm thời chỉ gộp theo Zalo ID trong cùng tài khoản |
| Q-08 | Spa dùng Zalo PC song song với hệ thống có bị đá phiên không? (Spike: chưa test Zalo PC; Zalo Web chắc chắn đá phiên, mã `3000`/`3003`.) | quy định vận hành, CH | Chủ dự án (UAT) | S2 | Mở |
| Q-09 | Gửi cho người lạ đã chặn tin từ người lạ và khi khách chấp nhận lời mời kết bạn (`friend_event` ADD) — spike chưa test. | CMP (khách chưa kết bạn), CH | PoC với spa | S6 | Mở |
| Q-10 | Ai được xem nội dung gốc của tin bị khách thu hồi? (Tạm thời: chỉ Chủ sở hữu.) | INB, `permissions.md` | Chủ dự án + pháp lý | S3 | Mở |
