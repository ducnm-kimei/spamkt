# Quyết định 25/12/2026: nhân viên chủ động mở hội thoại Zalo

Chủ dự án yêu cầu: khách chưa có hội thoại thì phải mở được hội thoại, và tra được SĐT trên Zalo ngay ở phần Khách hàng.

| ID | Quyết định |
| --- | --- |
| W1 | SĐT chưa có trong CRM: tra được trên Zalo thì **tạo khách rồi nhắn**. Không gửi tin khi chưa có hồ sơ khách (bất biến 6). |
| W2 | Ai có `chat.send` phủ tài khoản Zalo thì dùng được. Người mở hội thoại **tự thành người phụ trách** (khi hội thoại chưa có người phụ trách `sale`). Không thêm quyền mới. |
| W3 | Triển khai bằng `make wf` (sprint S34). |

Giới hạn giữ nguyên: tra SĐT 30 lượt/giờ mỗi tài khoản (A16), dùng chung với mã đăng ký app khách; chỉ tra từng số khi nhân viên bấm, không tra hàng loạt, không tra khi đang gõ (ADR 0001). Không đổi quyết định cho tin tự động (ADR 0003 M10/Q2) và campaign (Q-50).
