# Soát ảnh UI S14-02 (18/12/2026)

## 1. Phạm vi
- 5 route gói dịch vụ công khai (S14-02a, `khach-goi-dich-vu*`, có mẫu ở `docs/design/customer-app/mockup.html`).
- 12 route nhân viên/nền tảng (S14-02b; 6 route nền tảng thuộc console Super Admin), không có trong demo/mẫu.
- Cố ý không chụp: `/kho` (chỉ redirect), `/push-check` (trang kỹ thuật).

## 2. Kết quả `make ui-shots ARGS="--require-auth"` (2026-12-18T13:44Z)
- Thư mục `.ui-shots/2026-12-18T13-44-04-043Z/`: 808 ảnh = 772 captured, 0 skipped, 36 failed.
- 24 ảnh product của 6 route nền tảng lỗi do `PLATFORM_HOST` của stack worktree khác `admin.spa.localhost`; chạy lại với `PLATFORM_HOST=admin.spa.localhost` → `.ui-shots/s14-02-platform/`: 32 captured, 0 skipped, 0 failed.
- 12 ảnh của `khach-dat-lich-dang-nhap`, `khach-dat-lich-giu-cho`, `khach-dat-lich-het-cho` lỗi có sẵn trên `origin/dev` (bước `ui-shots-plan.mjs` chỉ chọn 1 radio, fixture có 2 cơ sở nên chưa chọn dịch vụ). Ngoài phạm vi S14-02.
- `make web-check` xanh (check-tokens 800 + 141 file, 0 màu thô).
- Mọi ảnh của 17 route mới đã chụp đủ ở 1280/390 × sáng/tối.

## 3. Lệch đã sửa
- L1: `apps/web/components/roles/create-role-dialog.tsx` có chuỗi tiếng Việt viết thẳng `(bản sao)`; chuyển sang khóa i18n `roles.dialog.copyName` (`apps/web/messages/vi.json`). Test: `apps/web/test/roles-page.test.tsx`.
- Không thấy lệch nhỏ nào khác ở 17 route mới.

## 4. Lệch lớn (để task sau, không sửa)
- `khach-goi-dich-vu-loi` chụp ra skeleton thay vì thông báo lỗi (react-query còn retry lúc chụp); cần sửa tooling ảnh.
- 3 route `khach-dat-lich-*` ở trên: sửa `ui-shots-plan.mjs` để chọn cơ sở + dịch vụ.
- Cấu hình `PLATFORM_HOST` mặc định của stack worktree cho `ui-shots` nền tảng.

## 5. Việc chưa làm
- Các mục ở (4).
- Ảnh trước/sau cho L1: không áp dụng (không đổi hiển thị).
