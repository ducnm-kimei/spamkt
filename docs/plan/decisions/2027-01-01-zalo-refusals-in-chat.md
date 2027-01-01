# Quyết định 01/01/2027: khách từ chối tin, và tin campaign chưa tới trong chat

Chủ dự án yêu cầu: mã không nhận người lạ không tính vào ngưỡng tự tạm dừng; tin không tới không hiện trong chat như đã gửi.

- Mã `119` (`CHATTABLE_RESULT_BLOCK`) và `122` (`CHATTABLE_RESULT_NOT_ALLOW_STRANGER`) là `blocked`: không gửi lại. Tên mã lấy từ Zalo Web; bằng chứng là quan sát production, chưa thử bằng tài khoản thử nghiệm.
- `122` (và `126`) không tính vào tỉ lệ tự tạm dừng. `119` vẫn tính.
- Tin `origin = campaign` ở trạng thái `failed` hoặc `unknown` không hiện trong hội thoại và dòng xem trước. Danh sách người nhận của campaign vẫn giữ. Tin nhân viên gửi tay vẫn hiện.
- Đánh đổi: tin `unknown` có thể đã tới khách; khi đó nó chỉ hiện lại nếu có echo từ Zalo.
