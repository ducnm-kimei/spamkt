# Quyết định 26/12/2026: campaign gửi một lần được kèm một ảnh

Chủ dự án yêu cầu campaign gửi một lần kèm ảnh (xét lại Q-56, US-CMP-26).

- Chỉ `broadcast`; campaign tự động (sự kiện, chuỗi, tái kích hoạt) vẫn chỉ gửi chữ (CHECK `campaigns_image_broadcast`, API 400).
- Một ảnh JPEG/PNG ≤ 5 MB, kiểm theo nội dung, mã hóa lại bỏ EXIF; key `tenants/<tenant_id>/campaign/<branch_id>/<image_id>`.
- Ảnh và nội dung đi trong **một** tin Zalo (nội dung là chú thích của ảnh; vẫn bắt buộc có nội dung), tính một tin trong hàng đợi theo tài khoản.
- Đổi hay gỡ ảnh theo đúng luật sửa nội dung (US-CMP-03/04): campaign đang tạm dừng thì phải duyệt lại; audit chỉ ghi `image: "changed"`.

Cách làm:

- Tải ảnh lên trước (`POST /campaigns/images?branchId=`, quyền `campaign.create` tại cơ sở), tạo/sửa campaign gửi `imageId`, nên ảnh và nội dung đổi cùng một phiên bản.
- Mỗi người nhận có một tin `image` và một dòng `attachments` riêng nhưng **cùng trỏ một object**. Object không bao giờ bị ghi đè hay xóa (tin đã gửi còn trỏ tới); ảnh bị thay hoặc tải lên rồi không lưu trở thành object mồ côi, tối đa 5 MB mỗi cái. Dự án chưa có dọn media; khi làm dọn hay xóa tin phải kiểm còn dòng nào trỏ tới key trước khi xóa object.

**Chưa kiểm trên Zalo thật:** chú thích ảnh qua zca-js 2.2.0 mới chỉ đối chiếu với mã thư viện (một tệp jpg/png/webp thì `msg` là `desc` của ảnh) và SDK giả. US-CMP-26 đòi kiểm trên tài khoản thử nghiệm: cần chủ dự án (hoặc người được chủ dự án cho dùng tài khoản thử) gửi thử trước khi dùng cho khách, gồm ảnh + chú thích hiện đúng một tin, echo/đồng bộ không nhân đôi, ảnh không bị méo (zca không được cấp `width`/`height` cho ảnh từ bộ nhớ).
