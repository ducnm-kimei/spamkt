# Cài đặt: tab "Đặt lịch" (dịch vụ, phòng, giờ mở cửa, kỹ năng, trang công khai, mẫu tin)

Brief: §8, §9 · Story: US-BKG-01, -02, -03, -12, -18, -22 (và US-BKG-06 cho công tắc trang công khai) · Vai trò: Chủ sở hữu (`booking.settings` `all`), Quản lý (`booking.settings` `branch`, Q-40 (1a)) · Cập nhật: 2026-11-14 (Q-40, Q-41, Q-42, Q-44 chốt)

**Đề xuất S18-01, chờ chủ dự án duyệt.**

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Management.tsx` (`Settings`, các tab "Thông tin spa", "Cơ sở", "Kết nối Zalo", "Thông báo", "Giao diện", "Tin mẫu & trường dữ liệu"); khung app `app-shell.md` (route `/cai-dat`, tab); khuôn trang cài đặt `staff.md`. Khung ASCII chỉ vẽ vùng nội dung. **Lấy từ demo:** thanh tab ngang trong Cài đặt, thẻ từng nhóm, bảng có nút "Thêm", biến mẫu tin dạng chip. **Không lấy:** công tắc tự duyệt (US-BKG-18: giao diện không có công tắc ở S4), giá bắt buộc (chỉ "Giá tham khảo", tùy chọn), mọi chỗ sửa không kiểm quyền. Ngoài phạm vi: ca làm, nghỉ (S5), gói liệu trình (Q-35), link đặt lịch chung không token (Q-38). Tên, giá, SĐT dưới đây là dữ liệu giả.

## Khối 1: tab "Đặt lịch" trong Cài đặt

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Cài đặt                                                                                      │
│ [1] Thông tin spa · Cơ sở · Kết nối Zalo · [Đặt lịch] · Thông báo · Giao diện · Tin mẫu       │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [2] Cơ sở đang cấu hình: [ Q.1 - 12 Lê Lợi ▾ ]                                                │
│ Nhóm: Dịch vụ · Theo cơ sở · Phòng/giường/máy · Giờ mở cửa · Kỹ năng · Trang công khai · Mẫu tin │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

1. Tab chỉ hiện khi có `booking.settings` (`app-shell.md` thêm dòng cùng cách tab "Kết nối Zalo"); không có quyền thì không có tab, gõ thẳng URL → 404 chung.
2. Bộ chọn cơ sở lọc các khối 3 đến 6; Quản lý chỉ chọn được cơ sở được phủ. Các khối 2, 5b, 7, 8 là của toàn spa (cần `all`).

## Khối 1b: Cài đặt đặt lịch dạng accordion (S18-09)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ [16] Đã xong 3/5 bước · Còn: Kỹ năng ▸ Mở                                   │
├──────────────────────────────────────────────────────────────────────────────┤
│ ▸ [x] Giờ mở cửa        #booking-setup-hours      Đã xong                   │
│ ▸ [x] Dịch vụ tại cơ sở  #booking-setup-services   Đã xong                   │
│ ▸ [x] Phòng/giường/máy   #booking-setup-resources  Đã xong                   │
│ ▾ [ ] Kỹ năng            #booking-setup-skills     Chưa xong                 │
│   (nội dung Khối 6)                                                          │
│ ▸ [ ] Bật đặt lịch       #booking-setup-enable     Chưa xong                 │
└──────────────────────────────────────────────────────────────────────────────┘
```

16. Mỗi lúc chỉ mở một bước; dòng tiêu đề bước là nút (`aria-expanded`/`aria-controls`, Enter/Space). Mỗi bước có dấu hoàn thành riêng; dòng tóm tắt đếm số bước đã xong và nêu bước còn thiếu đầu tiên.
17. Khi tải trang và `hashchange`, mở và cuộn tới bước khớp hash (`#booking-setup-hours` … `#booking-setup-enable`). Không có hash hoặc hash lạ → mở bước đầu tiên chưa xong; đã xong hết → mở `hours`.
18. Checklist giữ nguyên mapping: `no_opening_hours` → `hours`, `no_service` → `services`, `no_resource` → `resources`, `no_doctor`/`no_performer` → `skills`; link checklist mở đúng bước accordion.

## Khối 2: Dịch vụ (toàn spa, US-BKG-01)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Dịch vụ (12/300)                                                       [+ Thêm dịch vụ]      │
│ Tìm: [        ]  Nhóm: Tất cả ▾  Trạng thái: Đang dùng ▾                                     │
├───────────────────────┬────────┬────────┬──────────┬───────────┬───────────────┬──────────────┤
│ Tên                   │ Phút   │ Dọn    │ Cần bác  │ Tài nguyên│ [3] Giá tham  │              │
│                       │        │ phòng  │ sỹ       │           │ khảo          │              │
├───────────────────────┼────────┼────────┼──────────┼───────────┼───────────────┼──────────────┤
│ Chăm sóc da cơ bản    │ 60     │ 10     │ Không    │ Giường    │ 350.000đ      │ [Sửa][Lưu trữ]│
│ Peel da sinh học      │ 45     │ 15     │ Có       │ Phòng     │ (trống)       │ [Sửa][Lưu trữ]│
│ Triệt lông (cũ)       │ 30     │ 5      │ Không    │ Máy       │ 200.000đ      │ [Khôi phục]  │
└───────────────────────┴────────┴────────┴──────────┴───────────┴───────────────┴──────────────┘
```

3. Cột "Giá tham khảo": tùy chọn, VNĐ, chỉ hiển thị cho khách ở trang công khai (Q-42 (3a)), không dùng để tính tiền. Form sửa: tên 1-120 ký tự (không trùng khi đang dùng), nhóm, mô tả ngắn, thời lượng 5-600 phút bước 5, dọn phòng 0-120 phút, "Cần bác sỹ", loại tài nguyên (phòng, giường, máy, không cần), thứ tự.
4. "Lưu trữ" thay cho xóa: dịch vụ `archived` không hiện ở form đặt lịch mới, lịch cũ vẫn hiện đúng tên; có "Khôi phục". Đạt 300 dịch vụ: nút "Thêm dịch vụ" khóa kèm "Đã đủ 300 dịch vụ".
5. Mỗi lần lưu ghi audit `service.changed` (id, hành động, mã trường đổi; không ghi giá trị).

## Khối 2b: Gói dịch vụ (catalog, S13-08, G3)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ [1] Gói dịch vụ (5/100)                                     [+ Thêm gói] [Nhập từ Excel]        │
├───────────────────────┬──────────────────────────────┬───────────┬───────────┬──────────────────┤
│ Tên gói               │ Dịch vụ trong gói            │ Giá tham  │ Trạng     │                  │
│                       │                              │ khảo      │ thái      │                  │
├───────────────────────┼──────────────────────────────┼───────────┼───────────┼──────────────────┤
│ Trị nám Melasma 10 b. │ Chăm sóc da ×6 · Điều trị ×4 │ 18.500.000│ Đang dùng │ [Sửa] [Lưu trữ] │
│ Trẻ hóa HIFU 5 buổi   │ Trẻ hóa HIFU ×5              │ (trống)   │ Lưu trữ   │ [Sửa] [Khôi phục]│
└───────────────────────┴──────────────────────────────┴───────────┴───────────┴──────────────────┘
```

1. Cần `booking.settings` `all` (Q-40 (1a), như danh mục dịch vụ); khối chỉ hiện cho người có quyền. Tối đa 100 gói đang dùng.
2. "Thêm gói/Sửa": tiêu đề 1–120 (không trùng khi đang dùng), mô tả ≤ 1.000, ảnh (png/jpg/webp qua khuôn `portal-assets`, hiện thẻ nhỏ), giá tham khảo tùy chọn, **1–5 dòng "dịch vụ + số buổi"** (mỗi dòng 1–100, dịch vụ đang hoạt động); "Lưu trữ" thay xóa, khôi phục được; gói lưu trữ không hiện khi bán.
3. "Nhập từ Excel" (US-KH-21): tải mẫu → tải file ≤ 5 MB ≤ 5.000 dòng → preview đếm hợp lệ/lỗi theo dòng → xác nhận chạy nền; mỗi dòng file một dịch vụ (tên gói, mô tả, giá, tên dịch vụ, số buổi), gộp theo tên gói; trùng tên gói đang dùng → cập nhật giữ id; ảnh tải tay sau.
4. Công bố lên app khách làm ở Cài đặt › App khách hàng (`portal.settings`, US-KH-21), không ở màn này; audit `booking.package_catalog_changed|imported` chỉ id/đếm.

## Khối 3: Theo cơ sở (bật dịch vụ, ghi đè thời lượng, US-BKG-01)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Dịch vụ tại Q.1 - 12 Lê Lợi                                                                  │
├───────────────────────┬──────────┬─────────────────────┬────────────────────────────────────┤
│ Dịch vụ               │ [6] Bật  │ Thời lượng (phút)   │ Dọn phòng (phút)                    │
├───────────────────────┼──────────┼─────────────────────┼────────────────────────────────────┤
│ Chăm sóc da cơ bản    │ [x]      │ 60 (theo spa)       │ [ 15 ]  ghi đè (spa: 10)  [Bỏ ghi đè]│
│ Peel da sinh học      │ [x]      │ [ 50 ] ghi đè (45)  │ 15 (theo spa)                       │
│ Triệt lông (cũ)       │ [ ]      │ Đã lưu trữ          │                                     │
└───────────────────────┴──────────┴─────────────────────┴────────────────────────────────────┘
```

6. Quản lý (`branch`) bật/tắt và ghi đè cho cơ sở mình; ô trống = dùng giá trị của spa. Dịch vụ đang có lịch tương lai mà bị tắt: vẫn lưu, lịch cũ giữ nguyên, hiện "Dịch vụ không còn nhận lịch mới tại cơ sở này".

## Khối 4: Phòng/giường/máy (US-BKG-02)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Phòng/giường/máy tại Q.1                                              [+ Thêm tài nguyên]    │
│ Phòng VIP 1      Phòng    ● Đang dùng                                  [Sửa] [Lưu trữ]       │
│ Giường 3         Giường   ● Đang dùng                                  [Sửa] [Lưu trữ]       │
│ [7] ! Không thể lưu trữ "Phòng VIP 1": còn 3 lịch tương lai chờ duyệt/đề xuất/đã xác nhận.    │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

7. Thêm: tên, loại (phòng, giường, máy), trạng thái `active`/`archived`; mỗi tài nguyên phục vụ một lịch tại một thời điểm. Lưu trữ khi còn lịch tương lai `pending`/`proposed`/`confirmed` → 409 `RESOURCE_IN_USE`, chỉ báo số lịch (không tên khách). Audit `resource.changed`.

## Khối 5: Giờ mở cửa, ngày đóng cửa, đặt trước (US-BKG-02, US-BKG-18)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Giờ mở cửa (giờ Việt Nam)                       [8] Khoảng 1          Khoảng 2               │
│ Thứ Hai   [x] Mở      08:00 - 12:00    13:00 - 20:00                                         │
│ ...                                                                                          │
│ Chủ nhật  [ ] Đóng cửa                                                                       │
│ [9] Ngày đóng cửa: 30/04/2027 Lễ    [+ Thêm ngày]                                            │
│ [10] Đặt trước tối thiểu [ 60 ] phút · tối đa [ 14 ] ngày · Bước khung giờ [ 30 ] phút        │
│                                                                              [Lưu thay đổi]  │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

8. Mỗi ngày 0-2 khoảng, khoảng không chồng nhau; ngày bỏ trống = đóng cửa.
9. Ngày đóng cửa đặc biệt theo ngày (lễ, sửa chữa); khách không chọn được ngày này.
10. Mặc định 60 phút và 14 ngày (như demo). **Không có công tắc tự duyệt**: mọi lịch qua người duyệt (US-BKG-18; cờ tắt ở DB, hàm thuần có test, không hiện giao diện). Audit `branch.booking_settings_changed`.

## Khối 6: Kỹ năng (nhân viên x dịch vụ, US-BKG-03)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Kỹ năng tại Q.1  [22] [Tìm nhân viên hoặc dịch vụ…]                          │
│ [Trạng thái: Tất cả ▾]  [Bác sỹ ▾]                            12 nhân viên   │
├─────────────────────────────────────────┬────────────────────────────────────┤
│ ┌─ Trần Văn Minh [Bác sỹ] ────────────┐ │ ┌─ Lê Thu Hà ──────────────────────┐ │
│ │ [x] Là bác sỹ ở cơ sở này  ● Đang HĐ│ │ │ [ ] Là bác sỹ ở cơ sở này ○ Tắt │ │
│ │ 5/12 dịch vụ                         │ │ │ 4/12 dịch vụ                     │ │
│ │ [x] Chăm sóc da   [x] Peel (bác sỹ)  │ │ │ [x] Chăm sóc da  [ ] Peel khóa   │ │
│ │ [x] Triệt lông    [ ] Khác           │ │ │ [x] Triệt lông   [ ] Khác        │ │
│ │                               [Lưu]  │ │ │                            [Lưu] │ │
│ └──────────────────────────────────────┘ │ └──────────────────────────────────┘ │
│ ┌─ Phạm Văn Nam (đã khóa) ────────────┐ │ ┌─ ... (lưới 2 cột, mỗi thẻ 1 Lưu)┐ │
└─────────────────────────────────────────┴────────────────────────────────────┘
```

11. Cờ "Bác sỹ" theo cơ sở; dịch vụ "cần bác sỹ" (`requiresDoctor`) bị vô hiệu kèm "Chỉ bác sỹ" khi cờ tắt, chỉ tick được khi cờ bật. Gán người làm không đủ kỹ năng → 422 `PERFORMER_NOT_QUALIFIED`.
12. Chỉ hiện nhân viên `active` có role ở cơ sở; người bị khóa hoặc gỡ khỏi cơ sở không được gợi ý, lịch tương lai của họ hiện "Người làm không còn khả dụng" cho người duyệt. Audit `staff_skill.changed`.
22. Lưới 2 cột thẻ nhân viên: tên, badge `[Bác sỹ]`, checkbox "Là bác sỹ ở cơ sở này", công tắc trạng thái, "5/12 dịch vụ", checkbox dịch vụ xếp **2 cột**, nút [Lưu] riêng từng thẻ (dùng bản nháp/lưu sẵn có, không đổi API). Tìm kiếm lọc cả tên nhân viên và tên dịch vụ bên trong thẻ, đánh dấu phần khớp; bộ lọc "Trạng thái" (`Tất cả`/`Chưa có kỹ năng`/`Đang hoạt động`) và "Bác sỹ" lọc phía client trên dữ liệu API trả về.

## Khối 5b: Quy tắc đặt lịch (S18-02/03)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Giờ đặt                                                                      │
│ (•) Theo bước (mặc định)                                                     │
│ ( ) Giờ cụ thể (mọi phút trong giờ mở cửa)                                   │
│ Gợi ý vẫn theo bước của cơ sở (N phút).                      [Lưu]  Đã lưu   │
├──────────────────────────────────────────────────────────────────────────────┤
│ Trùng lịch                                                                   │
│ (•) Chặn (mặc định)                                                          │
│ ( ) Cho nhân viên đặt chồng khi xác nhận                                     │
│ Khách đặt online luôn bị chặn trùng; giờ mở cửa, ca, kỹ năng vẫn kiểm.       │
│                                                              [Lưu]  Đã lưu  │
└──────────────────────────────────────────────────────────────────────────────┘
```

19. Hai thẻ nằm ngoài 5 bước accordion, chỉ hiện với `booking.settings` phạm vi `all`; Quản lý `branch` không thấy các thẻ này. Mỗi thẻ có [Lưu] riêng và trạng thái đã lưu/đang lưu/lỗi.
20. Đổi `booking.startMode` (`step`/`exact`) hay `booking.overlapPolicy` (`block`/`staff_override`) ghi audit `tenant.settings_changed` chỉ với mã khoá (`booking_start_mode`, `booking_overlap_policy`), không ghi giá trị. Bật `staff_override` phải qua hộp xác nhận cảnh báo mất tác dụng chống trùng.
21. Q-84/Q-85 vẫn mở: giao diện hiển thị mặc định an toàn (`step`, `block`) chờ chủ dự án chốt.

## Khối 7: Công tắc "Cho khách đặt lịch trực tuyến" (toàn spa, Q-44 (a), Q-42 (4))

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Cho khách đặt lịch trực tuyến   [ Tắt ]   (booking.publicEnabled, mặc định Tắt)              │
│ [13] ! Chưa trừ ca làm của nhân viên (có ở bản sau); Quản lý có thể phải đề xuất giờ khác.   │
│ [14] Văn bản đồng ý trên trang (phiên bản v3)                                                │
│ [Tôi đồng ý cung cấp thông tin để Spa Minh Anh liên hệ xác nhận lịch.                    ]   │
│                                                              [Khôi phục mặc định] [Lưu]      │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

13. Chỉ người có `booking.settings` phạm vi `all` thấy và bật; khóa `booking.publicEnabled` trong `tenants.settings`. Bật phải qua hộp xác nhận nhắc lại cảnh báo. Khi tắt, trang công khai và "Gửi link đặt lịch" trả 409 `BOOKING_DISABLED`.
14. Văn bản đồng ý lưu kèm `consentTextVersion`; sửa thì tăng phiên bản; mỗi yêu cầu đặt lịch lưu phiên bản + thời điểm khách tích (không phải đồng ý da/sức khỏe của Q-28).

## Khối 8: Mẫu tin tự động (toàn spa, US-BKG-12, Q-41 (1a))

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Mẫu tin: [ Đã nhận yêu cầu ▾ ] Đã xác nhận · Đề xuất giờ khác · Từ chối                       │
│ Biến: {ten_khach} {dich_vu} {gio_hen} {co_so} {link} {ly_do}   (bấm để chèn)                 │
│ ┌──────────────────────────────────┐  ┌───────────────────────────────────────────────────┐ │
│ │ Dạ {co_so} đã nhận yêu cầu {dich_│  │ [15] Xem trước (dữ liệu giả)                       │ │
│ │ vu} của {ten_khach} lúc {gio_hen}│  │ Dạ Cơ sở Quận 1 đã nhận yêu cầu Peel da sinh học   │ │
│ │ ...                              │  │ của chị Ngọc Anh lúc 15:00 14/11. Spa sẽ xác nhận. │ │
│ └──────────────────────────────────┘  └───────────────────────────────────────────────────┘ │
│ [Khôi phục mẫu mặc định]                                                       [Lưu mẫu]     │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

15. Bốn mẫu: "Đã nhận yêu cầu", "Đã xác nhận", "Đề xuất giờ khác", "Từ chối". Xem trước dùng dữ liệu giả, không dữ liệu khách thật. Biến lạ → báo lỗi tại ô; mẫu không chứa SĐT, ghi chú nội bộ, dữ liệu da/sức khỏe. "Khôi phục mẫu mặc định" xóa bản sửa của spa (hộp xác nhận). Chưa sửa thì dùng mẫu mặc định của nền tảng. Tin gửi qua hàng đợi, hiện trong hộp chat với nhãn "Tin tự động" (`inbox.md`).

## Mobile (390 px, ≤ 40 cột)

```
┌──────────────────────────────────────┐
│ Cài đặt                              │
│ Cơ sở | Kết nối | [Đặt lịch] | ▸     │
│ Cơ sở: [ Q.1 - 12 Lê Lợi        ▾ ]  │
├──────────────────────────────────────┤
│ ▾ Đã xong 3/5 bước · Còn: Kỹ năng   │
│ ▸ #booking-setup-skills  Chưa xong   │
├──────────────────────────────────────┤
│ Kỹ năng · 12 nhân viên               │
│ [Tìm nhân viên/dịch vụ…]             │
│ [Tất cả ▾] [Bác sỹ ▾]                │
│ ┌──────────────────────────────────┐ │
│ │ Trần Văn Minh [Bác sỹ]   ● HĐ    │ │
│ │ [x] Là bác sỹ ở cơ sở này        │ │
│ │ 5/12 dịch vụ                     │ │
│ │ [x] Chăm sóc da [x] Peel khóa    │ │
│ │ [x] Triệt lông  [ ] Khác         │ │
│ │                         [Lưu]    │ │
│ └──────────────────────────────────┘ │
├──────────────────────────────────────┤
│ Dịch vụ (12)            [+ Thêm]     │
│ Chăm sóc da cơ bản 60 p · Giường     │
│ Giá tham khảo 350.000đ      [Sửa]    │
├──────────────────────────────────────┤
│ Cho khách đặt lịch trực tuyến [Tắt]  │
└──────────────────────────────────────┘
```

Thẻ gập một cột; lưới kỹ năng thành thẻ 1 cột, tìm kiếm + 2 chip lọc (`Trạng thái`, `Bác sỹ`) trên đầu, bảng thành thẻ có nhãn cột; xem trước mẫu tin nằm dưới ô soạn.

## Trạng thái rỗng, đang tải, lỗi

- Chưa có dịch vụ: "Chưa có dịch vụ nào. Thêm dịch vụ đầu tiên." Chưa có tài nguyên: "Cơ sở chưa có phòng/giường/máy. Dịch vụ cần tài nguyên sẽ không có khung giờ." Chưa có giờ mở cửa: "Chưa đặt giờ mở cửa: cơ sở không nhận lịch."
- Lưới kỹ năng: đang tải hiện khung xương thẻ; lọc không khớp "Không có nhân viên khớp. [Xóa bộ lọc]"; cơ sở chưa có người "Chưa có nhân viên ở cơ sở này."; lỗi tải "Không tải được danh sách kỹ năng. [Thử lại]".
- Đang tải: khung xương. Lỗi tải: "Không tải được cài đặt. [Thử lại]". Lưu xung đột: "Cài đặt vừa được người khác sửa. [Tải lại]". Lưu thẻ kỹ năng xung đột theo `version`: giữ bản nháp, hiện thông báo tải lại; 403 khi lưu: "Bạn không có quyền sửa mục này."
- 409 `RESOURCE_IN_USE`: "Còn N lịch tương lai dùng tài nguyên này." 403: "Bạn không có quyền sửa mục này." (mục ngoài phạm vi chỉ hiện khóa, không có nút).

## Biến thể theo quyền

| Người dùng | Tab "Đặt lịch" | Dịch vụ toàn spa, mẫu tin, công tắc công khai | Theo cơ sở, phòng, giờ mở cửa, kỹ năng |
| --- | --- | --- | --- |
| Chủ sở hữu (`booking.settings` `all`) | có | sửa được | mọi cơ sở |
| Quản lý (`booking.settings` `branch`) | có | không thấy khối 2, 7, 8 (danh mục toàn spa chỉ đọc qua form đặt lịch) | chỉ cơ sở mình, bộ chọn cơ sở giới hạn |
| Sale, KTV, Bác sỹ (không có quyền) | không có tab, URL → 404 | không | không |
| Custom role có `booking.settings` `all` | có | sửa được | mọi cơ sở; không cấp được quyền hơn mức của chính mình (`permissions.md` §6) |
| **Khối 5b: Quy tắc đặt lịch** | `booking.settings` `all`: thấy và lưu 2 thẻ | Quản lý `branch` không thấy 2 thẻ | Không có quyền: không thấy |
