# Thử đường tiếng (gọi thoại, giai đoạn 0)

**Câu hỏi (02/01/2027):** hai điện thoại có nghe được nhau không, khi LiveKit tự host trên máy đặt sau router và không mở cổng nào?

**Kết quả:** được. Với LiveKit tự host + Cloudflare TURN, không mở cổng, chủ dự án nghe được cả hai chiều. Chưa ghi nhận: thử bằng 4G, iPhone khi khóa màn hình.

**Trang `/call-test` không được giữ lại:** đó là trang cấp token phòng chỉ bằng một mã dùng chung, không có đăng nhập hay phân quyền. Mã nguồn nằm ở commit `2b6b838b`, chỉ có trên nhánh cục bộ `feat/in-app-calling` của máy dev (chưa đẩy lên GitHub).

Cách bật LiveKit trên server: [`deploy/server/README.md`, mục "Gọi thoại trong app (LiveKit)"](../../../deploy/server/README.md#gọi-thoại-trong-app-livekit). Đặc tả: [`docs/plan/in-app-calling-spec.md`](../../plan/in-app-calling-spec.md).
