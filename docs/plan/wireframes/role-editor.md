# Role: danh sách và ma trận quyền theo phạm vi

Mục đích: xem role hệ thống, nhân bản thành custom role, chọn quyền + phạm vi; giao diện chỉ cho chọn những gì người dùng được phép cấp (chống leo thang), server kiểm lại. Vai trò: Chủ sở hữu (`role.manage` all), Quản lý (`role.manage` branch). Story: US-TEN-14…17. Desktop là chính (ma trận rộng); mobile chỉ xem.

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Management.tsx` (`Staff`, tab "Vai trò & quyền", hộp "Trình sửa vai trò"); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 5.5; task S3-00d. Khung app (sidebar trái, topbar, thanh điều hướng dưới trên mobile): `app-shell.md`; khung ASCII dưới đây chỉ vẽ vùng nội dung. Theo demo: dải "Không thể cấp quyền lớn hơn của bạn. Vai trò hệ thống chỉ đọc; hãy nhân bản để tùy chỉnh.", danh sách vai trò dạng lưới thẻ ("Vai trò hệ thống" / "Bị khóa" / "Vai trò tùy chỉnh", nút "Nhân bản & chỉnh quyền"), trình sửa có mục "Quyền nhạy cảm · Tách riêng" và dòng "Quyền kết nối Zalo chỉ dành cho Chủ sở hữu, không thể cấp.". **Giữ của sản phẩm:** ma trận theo từng quyền của `permissions.md` (demo gộp module × Xem/Thao tác: không đủ cho chống leo thang). Chữ "Role" → "Vai trò" theo Q-31.

## Desktop: danh sách role

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Nhân viên & quyền › [ Vai trò & quyền ]                      [+ Tạo vai trò tùy chỉnh]       │
├───────────────────────────────┬────────────┬──────────────┬──────────────────────────────────┤
│ Role                          │ Loại       │ Đang gán     │                                  │
├───────────────────────────────┼────────────┼──────────────┼──────────────────────────────────┤
│ [1] Chủ sở hữu (khóa)         │ Hệ thống   │ 1 người      │ [Xem]                            │
│ Quản lý                       │ Hệ thống   │ 3 người      │ [Xem] [Nhân bản]                 │
│ Bác sỹ                        │ Hệ thống   │ 2 người      │ [Xem] [Nhân bản]                 │
│ Sale                          │ Hệ thống   │ 8 người      │ [Xem] [Nhân bản]                 │
│ KTV                           │ Hệ thống   │ 9 người      │ [Xem] [Nhân bản]                 │
│ Lễ tân                        │ Tùy chỉnh  │ 2 người      │ [Sửa] [Nhân bản] [Xóa]           │
└───────────────────────────────┴────────────┴──────────────┴──────────────────────────────────┘
```

1. Chủ sở hữu: chỉ xem, không nhân bản (US-TEN-16). Role hệ thống khác: chỉ xem + nhân bản (theo đề xuất P-01 (a); nếu chọn (b) thì có thêm [Sửa] và [Khôi phục mặc định]). [Xóa] bị khóa khi "Đang gán" > 0 (`ROLE_IN_USE`).

## Desktop: sửa custom role (ma trận)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ ← Role   Lễ tân (nhân bản từ Sale)                                    [Hủy]  [Lưu]           │
│ Tên role [Lễ tân                         ]     [2] Đang gán cho 2 người ở Q.1                │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [3] Quyền                          │ Không │ Của mình │ Được chỉ định │ Cơ sở │ Toàn chuỗi │ │
│                                    │       │  (own)   │  (assigned)   │(branch)│   (all)   │ │
├────────────────────────────────────┼───────┼──────────┼───────────────┼────────┼───────────┤ │
│ Hộp chat                                                                                   │ │
│   Xem hội thoại        chat.view   │   ○   │    ○     │      ●        │   ○    │   ░       │ │
│   Gửi tin              chat.send   │   ○   │    ○     │      ●        │   ○    │   ░       │ │
│   Chỉ định hội thoại   chat.assign │   ●   │    –     │      –        │   ○    │   ░       │ │
│ Khách hàng                                                                                 │ │
│   Xem khách            customer.view│  ○   │    ○     │      ○        │   ●    │   ░       │ │
│   Sửa khách            customer.edit│  ●   │    ○     │      ○        │   ○    │   ░       │ │
│ [4] Nhạy cảm !                                                                             │ │
│   Xem SĐT đầy đủ  customer.phone.full│ ●   │    –     │      ○        │   ○    │   ░       │ │
│   Xuất danh sách khách customer.export│ ●  │    –     │      –        │   ░    │   ░       │ │
│   Xem da/sức khỏe customer.clinical.view│●│    –     │      ○        │   ○    │   ░       │ │
│ Lịch hẹn · Ca làm · Campaign · Báo cáo · Nhân viên & role · Cài đặt  (thu gọn) ▸           │ │
│ [5] Kho (Phase 2 — chưa có trong gói)                                          ░ khóa      │ │
│ [6] Kết nối Zalo  channel.connect   Chỉ Chủ sở hữu — không cấp được cho role khác          │ │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [7] ! Không lưu được: bạn không có customer.view ở phạm vi "Toàn chuỗi".                    │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

Ký hiệu: `●` đang chọn, `○` chọn được, `░` không chọn được vì vượt quyền của bạn (tooltip: "Bạn chỉ có quyền này ở phạm vi Cơ sở"), `–` quyền không hỗ trợ phạm vi đó.

2. Role đang gán: lưu thay đổi áp ngay cho những người này (US-TEN-17); nếu bạn không đủ quyền với một trong số họ → server 403, banner [7] nêu lý do.
3. Mỗi dòng là một quyền trong danh mục `packages/shared/src/permissions.ts`, nhóm theo module, nhãn tiếng Việt + mã `module.action` nhỏ bên cạnh. Một hàng chọn đúng một ô (radio).
4. Nhóm nhạy cảm tách riêng, nền cảnh báo; bật một ô nhạy cảm mở hộp xác nhận lần hai ("Quyền này cho phép … Mỗi lần xem được ghi nhật ký").
5. Quyền Phase 2 hiện để biết trước, khóa toàn hàng.
6. `channel.connect` không có ô chọn (US-TEN-16).
7. Lỗi server (`ROLE_ESCALATION`, `VERSION_CONFLICT` "Role vừa được người khác sửa, tải lại để xem bản mới") hiện ở đây; không mất lựa chọn đang sửa.

## Biến thể

- **Quản lý (`role.manage` branch):** cột "Toàn chuỗi" toàn `░`; các quyền Quản lý không có đều `░`.
- **Mobile:** chỉ xem: mỗi quyền một dòng "Xem khách — Cơ sở"; nút sửa ẩn, gợi ý "Sửa role trên máy tính".
- **Không có `role.manage`:** mục "Role và quyền" không có trong menu; gọi URL trực tiếp → trang 403.
