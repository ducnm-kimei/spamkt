# Cấu hình đặt lịch mặc định cho cơ sở mới (chủ dự án duyệt 08/12/2026)

Bối cảnh: spa `demospa` không đặt được lịch vì bật "theo ca làm" khi chưa có ca và dịch vụ cần giường khi cơ sở chưa có giường; màn hình chỉ báo "không có khung giờ".

- **B1.** Một khung mặc định chung của nền tảng, **chép vào mỗi cơ sở lúc tạo** (cơ sở đầu tiên khi tạo spa và mọi cơ sở thêm sau). Chép xong là dữ liệu của spa, sửa tự do; đổi khung sau này **không** ghi đè cơ sở đã có. Không backfill cơ sở đã tồn tại.
- **B2.** Khung: giờ mở cửa 08:00–20:00 cả 7 ngày; `use_shifts` tắt; bước giờ 30 phút; đặt trước tối thiểu 60 phút; đặt xa tối đa 30 ngày; 2 giường.
- **B3.** 1–2 dịch vụ mẫu, tên ghi rõ là mẫu, không yêu cầu bác sỹ hay máy. Dịch vụ là của cả spa: tạo một lần khi tạo spa, cơ sở sau chỉ bật dịch vụ mẫu còn đang hoạt động, không tạo trùng. Không tự công bố lên app khách.
- **B4.** Không tạo sẵn nhân viên, người thực hiện, kỹ năng hay ca.
- **B5.** Màn tạo lịch của nhân viên nói rõ lý do không có giờ trống; mỗi cơ sở có checklist thiết lập. Trang công khai của khách **không** lộ lý do nội bộ.
