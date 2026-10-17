# Câu hỏi mở

Gom từ brief và mục "Câu hỏi mở" của các tài liệu trong `docs/plan/`. Chỉ thêm, không xóa. Khi một câu đã được trả lời, đổi trạng thái và ghi câu trả lời. Cook không tự trả lời các câu này thay chủ dự án.

| ID | Câu hỏi | Ảnh hưởng | Người trả lời | Cần trước | Trạng thái |
| --- | --- | --- | --- | --- | --- |
| Q-01 | Hạn mức gửi an toàn cho khách chưa kết bạn (tin/giờ, tin/ngày mỗi tài khoản) — brief §14 để đo trong PoC. | `zalo-channel`, cấu hình rate limiter, CMP | Chủ dự án + PoC với spa thật | S6 | Mở |
| Q-02 | Tài khoản Zalo thử nghiệm cho spike S0-10 (không dùng Zalo thật của spa khi chưa có PoC). | S0-10 | Chủ dự án | S0-10 | Mở |
| Q-03 | Domain gốc cho subdomain SaaS (ví dụ `<slug>.app.vn`)? | S0-09 (chỉ cấu hình), TEN, Caddy production | Chủ dự án | S1 | Mở |
| Q-04 | Nhà cung cấp cloud tại Việt Nam và object storage cụ thể; có KMS không? | `deploy/server`, `KeyProvider` | Chủ dự án | S8 | Mở (S0 dùng master key từ env/secret file) |
| Q-05 | Kênh OTP đăng nhập (SMS brandname, Zalo ZNS hay email) khi bật OTP? | TEN (S1) | Chủ dự án | S1 | Mở |
| Q-06 | Ngưỡng SLA mặc định "chưa trả lời quá X phút" và giờ im lặng mặc định? | INB, PUSH (S3) | Chủ dự án | S3 | Mở |
