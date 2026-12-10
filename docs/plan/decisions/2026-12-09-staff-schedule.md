# Lịch làm việc nhân viên: mặc định đi làm, chỉ ghi ngoại lệ (chủ dự án duyệt 09/12/2026)

Bối cảnh: bắt quản lý gán ca từng người từng ngày thì không ai làm; ca mặc định trống; hộp thoại gán ca chỉ chọn được một mẫu; Sale/lễ tân không có chỗ nào để xem ai làm ngày nào vì ca chỉ gắn với `branch_performers` (KTV, bác sỹ).

- **C1. Mẫu ca có sẵn.** Mỗi cơ sở mới được chép các mẫu "Cả ngày" (theo giờ mở cửa, có thể nhiều đoạn), "Ca sáng", "Ca chiều" cùng lúc với khung B1–B4. Chép xong là dữ liệu của spa, sửa tự do; không backfill cơ sở cũ (như B1). Ca chỉ là khoảng thời gian được nhận khách; các mốc giờ chọn được vẫn do bước giờ và thời lượng dịch vụ quyết định, không ai phải chia nhỏ ca.
- **C2. Mặc định đi làm.** Mỗi nhân viên có role ở cơ sở có **lịch tuần mặc định** (mặc định các ngày mở cửa, mẫu "Cả ngày"). Không sinh dòng `shifts` hàng loạt; khả dụng tính lúc truy vấn (giữ quyết định 41).
- **C3. `shifts` là ngoại lệ.** Dòng `shifts` của một ngày thay thế lịch tuần của ngày đó (làm thêm, đổi ca, chỉ ca sáng). Một ngày chọn được **nhiều mẫu** (sáng + chiều, hoặc "Cả ngày"); không chồng giờ (`SHIFT_OVERLAP` như cũ).
- **C4. Nghỉ do chính nhân viên báo.** Nhân viên tự xem lịch của mình và gửi yêu cầu nghỉ (cả ngày, chỉ buổi sáng, chỉ buổi chiều); người có quyền duyệt xử lý. Đã duyệt thì giờ đó không còn trống. Không có cách nào khác để bớt ca mặc định ngoài yêu cầu nghỉ và ngoại lệ do quản lý đặt.
- **C5. Mở rộng cho mọi nhân viên.** Lịch làm việc và yêu cầu nghỉ áp cho **mọi nhân viên có role ở cơ sở** (Sale, lễ tân, KTV, bác sỹ), không chỉ người làm dịch vụ. Với người không phải người làm, lịch chỉ để quản lý theo dõi; **không** đổi khả dụng đặt lịch. Đây **không phải check-in ca** (Phase 2): không chấm công, không ghi giờ vào ra thực tế.
- **C6. Thiết lập dễ hiểu.** Cài đặt đặt lịch đi theo từng bước (giờ mở cửa, dịch vụ, chỗ làm việc kèm số lượng, ai làm được dịch vụ nào, bật nhận lịch); "Kỹ năng" đổi tên thành "Ai làm được dịch vụ nào" kèm chú thích; số lượng phòng/giường/máy nhập trực tiếp. Phần nâng cao (ngày nghỉ, tin mẫu, tự duyệt) thu gọn.
- **Ảnh hưởng tài liệu.** Sửa quyết định 41 và `erd.md` mục 15 (`shifts`, `time_off_requests`), thêm bảng lịch tuần; B4 ("không tạo sẵn ca") được thay bằng C1–C2 cho phần ca.
- **Ranh giới.** Chạm RLS, khóa chống trùng và quyền có phạm vi nên mọi task thuộc R3, review đủ `tenant-reviewer` và `security-reviewer`.
