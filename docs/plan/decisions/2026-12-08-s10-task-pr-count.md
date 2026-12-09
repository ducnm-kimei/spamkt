# S10 — số PR trong một task

Ngày: 08/12/2026 · Trạng thái: chủ dự án đã chốt trong hội thoại điều phối S10.

Chỉ đạo nguyên văn: **“chấp nhận việc hơn 3 pr 1 task”**.

Áp dụng vào kế hoạch S10 hiện tại:

- **S10-04:** giữ 5 phase `S10-04a`…`S10-04e` trong cùng task S10-04.
- **S10-05:** giữ 8 phase `S10-05a`…`S10-05h` trong cùng task S10-05.
- Quyết định này thay yêu cầu tách S10-28/29/30 chỉ vì vượt 3 PR/task trong các kế hoạch chuẩn bị. Phụ thuộc S10-05 → S10-04 và S10-25/26 → S10-05 tiếp tục dùng task gốc.
- Mỗi PR phải nhỏ, có phạm vi rõ, kiểm thử và review theo quy trình; độ sâu nhánh đang chồng tối đa 3. Cổng task chạy sau khi hoàn thành toàn bộ phase của task, cổng sprint chạy trước khi đóng S10.

Điều phối đã đưa quyết định vào kế hoạch/prompt S10-04 đang chạy và hồ sơ chuẩn bị S10-05 được lưu tại `.cook2/lanes/S10-05-state/`. Khi đồng bộ tài liệu lên nhánh tích hợp, dẫn quyết định này trong `docs/plan/tasks/S10.md` ở luật số PR và phạm vi S10-04/S10-05.
