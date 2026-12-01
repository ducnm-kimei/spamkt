# Mẫu danh sách kiểm cổng giai đoạn 4

Mẫu ghi nhận cho Q-68 (a), Q-70 (a) và US-CMP-28 (S7-19). Khi đóng S7, chép mục **Cổng giai đoạn 4** cùng các mục con bên dưới vào `.cook2/S7/OWNER-REPORT.md` (ngoài git), để chủ dự án tiếp tục ghi và xác nhận.

Đây không phải điều kiện đóng task hoặc sprint. Cook không đánh dấu ô kiểm, không kết luận cổng và không tự xác nhận thay chủ dự án. Khi cổng chưa được xác nhận, S9 go-live (trước 01/12/2026 đánh số S8) chờ xác nhận của chủ dự án.

Không ghi tên khách, SĐT, nội dung tin, tên Zalo hoặc Zalo ID vào mẫu, sổ theo dõi hay ảnh chụp dùng làm bằng chứng. Chỉ dùng slug tenant và 4 ký tự cuối của mã tài khoản kênh.

## Cổng giai đoạn 4

**Trạng thái: chưa xác nhận.**

Điều kiện trước: campaign đang tắt theo gói cho spa thật theo Q-57 (a). Chủ dự án quyết định bật campaign cho các spa pilot trước khi bắt đầu theo dõi; mẫu này không cấp quyền hay tự bật campaign.

### Tenant pilot (ghi tay)

Hệ thống không có cờ pilot. Chủ dự án ghi danh sách tenant pilot bằng tay; tìm tenant theo tên hoặc slug trên trang sức khỏe kênh.

| Slug tenant | Mã TK (4 ký tự cuối) | Ngày bắt đầu | Ngày kết thúc |
| ----------- | -------------------- | ------------ | ------------- |
|             |                      |              |               |

Mỗi tài khoản một dòng. Nếu tài khoản bị gỡ trong thời gian pilot, giữ lại dòng này và ghi thời điểm gỡ trong sổ.

### Cách đọc và ghi mỗi ngày

1. Super Admin mở `/quan-tri/kenh-zalo`, chọn **Tất cả** và tìm slug tenant trong bảng pilot. Bộ lọc mặc định chỉ hiện tenant có tài khoản không ổn; khi danh sách rỗng có thể bấm **Xem tất cả tenant**, ô tìm vẫn được giữ.
2. Mở chi tiết tenant, bấm **Tải thêm** đến khi hết các trang tài khoản, rồi bấm **Làm mới** và chờ hoàn tất. Nếu tải lỗi, ghi rõ lần ghi bị thiếu; bảng và mốc cũ còn trên màn hình không phải một lần đọc mới.
3. Ghi đúng mốc **Cập nhật lúc** (ngày và giờ Việt Nam), cùng trạng thái của từng mã TK, kể cả **Chưa xác nhận**. Thực hiện mỗi ngày, các lần ghi cách nhau không quá 24 giờ; ngày lỡ ghi phải nêu rõ, không suy diễn hay điền bù từ trạng thái hiện tại.
4. Nhờ người có quyền của tenant xem trang **Campaign** và lịch sử trạng thái campaign; ghi số campaign tự tạm dừng vì `error_rate` hoặc `channel_down` trong khoảng theo dõi, cùng lý do. Trang Super Admin không đếm campaign và không cung cấp lịch sử này. Tránh đếm trùng cùng một lần tạm dừng giữa các lần ghi.
5. Có thể kèm ảnh chụp màn hình đã kiểm tra không chứa dữ liệu bị cấm ở đầu mẫu. Ảnh chụp dữ liệu giả của công cụ chỉ để đối chiếu giao diện, không là bằng chứng vận hành pilot.

### Sổ theo dõi

| Cập nhật lúc | Slug tenant | Mã TK (4 ký tự cuối) | Trạng thái | Lý do / mã đóng | Rớt 24h | Nhận cuối | Campaign tự tạm dừng (trang Campaign và lịch sử trạng thái của tenant: `error_rate`, `channel_down`) | Người ghi |
| ------------ | ----------- | -------------------- | ---------- | --------------- | ------- | --------- | ---------------------------------------------------------------------------------------------------- | --------- |
|              |             |                      |            |                 |         |           |                                                                                                      |           |

Ghi rõ ngày lỡ ghi, khoảng thiếu dữ liệu, lần rớt đã giải thích, tài khoản bị gỡ và nguồn xác nhận trong ghi chú dưới sổ. Không cộng các cửa sổ **Rớt 24h** chồng lấn thành tổng số lần rớt của cả pilot.

### Giới hạn khi đọc số liệu

- Trang chỉ thể hiện trạng thái hiện tại và cửa sổ 24 giờ gần nhất, không lưu lịch sử. **Rớt 24h** chỉ đếm lần rời **Đã kết nối** (`connected`), không tách riêng số lần **Bị ngắt** (`taken_over`).
- Sau khi khôi phục, lý do trước đó không được giữ trên trang. Khi **Rớt 24h > 0**, hỏi chủ spa xem trang **Kênh Zalo** của họ và ghi lại lời giải thích cùng lý do / mã đóng còn thấy được; thiếu bằng chứng thì ghi chưa xác nhận.
- Chuyển sang **Đã dừng** (`blocked`) từ trạng thái khác **Đã kết nối** không tăng số rớt. Phải xem cả trạng thái và lý do, không kết luận chỉ từ số rớt bằng 0.
- Ghi cả **Chưa xác nhận**: tài khoản có thể còn được đếm trong `connected` nhưng dò sống chưa được xác nhận; không coi đây là tài khoản đang khỏe.
- Tài khoản bị gỡ biến mất khỏi danh sách. Phải đối chiếu bảng pilot và ghi việc gỡ, không coi tài khoản biến mất là đã khôi phục.

### Danh sách kiểm cho từng spa

Chép riêng danh sách này cho từng slug tenant trong bảng pilot. Chỉ chủ dự án đánh dấu sau khi kiểm tra bằng chứng.

Slug tenant: ____________________

- [ ] Campaign đã chạy ít nhất 14 ngày (≥ 14 ngày).
- [ ] Sổ đủ từng ngày, các lần ghi cách nhau không quá 24 giờ; ngày lỡ ghi và khoảng thiếu đã ghi rõ.
- [ ] Không có **Bị ngắt**, **Đã dừng**, khóa hoặc lỗi `blocked` bất thường.
- [ ] Mọi lần rớt trong thời gian pilot đã có lời giải thích và được ghi lại.
- [ ] Không có campaign tự tạm dừng vì lỗi (`error_rate`, `channel_down`), đã đối chiếu trang Campaign và lịch sử trạng thái của tenant.
- [ ] Chủ dự án đã xác nhận trên thiết bị và tài khoản Zalo thật rằng Zalo không báo hạn chế.
- [ ] Gửi và nhận tin bình thường trên tài khoản Zalo thật của spa.

### Kết luận (chỉ chủ dự án điền)

Kết quả: Đạt / Không đạt / Chưa đủ dữ liệu: ____________________

Người xác nhận: ____________________

Ngày xác nhận: ____________________

Bằng chứng và ghi chú: ____________________
