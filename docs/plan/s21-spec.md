# Đặc tả S21: Giao diện & thương hiệu — sidebar, lịch cá nhân, màu thương hiệu, upload logo

Sprint: **S21**. Nguồn: yêu cầu chủ dự án ngày 16/12/2026; `docs/plan/tasks/S21.md`; Q-87 trong `docs/plan/open-questions.md`.

Trạng thái: đề xuất mặc định, **chưa xác nhận bởi chủ dự án**; Q-87 còn **Mở**. Tài liệu này chốt cách hiểu để S21-02…S21-06 code được ngay, **không** phải chủ dự án đã trả lời.

## 0. Phạm vi

- PR S21-01a (file này + dòng Q-87 trong `open-questions.md` + liên kết ở `sprint-plan.md`) là **docs only**: không code, không migration, không route, không `make`/Docker.
- Ảnh hiện trạng của chủ dự án không nằm trong git và người viết đặc tả không xem được; mô tả hiện trạng dựa trên scout của `docs/plan/tasks/S21.md` và đọc mã. bộ ảnh đề xuất không nằm trong git, không link. Ảnh đối chiếu do `make ui-shots` sinh ra, không vào git.
- Số dòng là trạng thái `dev` ngày 16/12/2026; S21-02…S21-06 phải `git grep` lại trước khi sửa vì số dòng trôi.
- Wireframe thuộc S21-01b (chưa tạo): `docs/plan/wireframes/sidebar-brand.md`, `docs/plan/wireframes/my-schedule.md`, `docs/plan/wireframes/brand-colour.md`.
- **Ngoài phạm vi:** code sản phẩm, migration, API/route mới, tự trả lời Q-87 thay chủ dự án.

## 1. Quyết định mặc định

| Mã | Mặc định | Mục |
| --- | --- | --- |
| D1 | Q-87 → **(a)**: một giá trị `brandColor` chung cho cả app nhân viên và cổng khách; mặc định an toàn, **chưa xác nhận**. | §5 |
| D2 | `brandColor` nhận mã hex khớp `^#[0-9a-fA-F]{6}$`, lưu chữ thường trong JSONB `tenants.settings`, **không migration**. | §5 |
| D3 | 8 tên cũ (`teal`, `emerald`, `blue`, `violet`, `pink`, `red`, `amber`, `slate`) vẫn đọc được, map sang hex tương ứng. | §5 |
| D4 | Server làm tối màu bằng `darkenForWhiteText` và trả cờ `darkened` để UI thông báo. | §5 |
| D5 | Sidebar: ô chọn cơ sở là nút + menu; hiện ô tìm khi ≥ 8 cơ sở. | §3 |
| D6 | Lịch: dải 7 ngày T2–CN; chuỗi ≥ 3 ngày liền không ca/nghỉ/lịch hẹn gộp một dòng. | §4 |
| D7 | Không đổi quyền/phạm vi/audit/khóa object `tenants/<tenant_id>/`. | §7 |
| D8 | Không log URL ký/khóa. | §2, §5, §7 |

## 2. S21-02 Upload logo lỗi trên server

**Hiện trạng.** `apps/web/components/settings/logo-field.tsx:44-51`: POST `/tenant/logo-upload` rồi `fetch(slot.url, { method: 'POST' })`; lỗi bị nuốt bằng `.catch(() => null)` và mọi lỗi thành `'upload'` (`:59-63`). `.env.example:137-142` mô tả `STORAGE_CORS_ORIGINS`, `STORAGE_PUBLIC_ENDPOINT` (production). **Nguyên nhân gốc chưa tái hiện**, chỉ nghi CORS/endpoint công khai.

**Tiêu chí:**

- PR ghi nguyên nhân gốc kèm log API/request mạng của bước POST lên slot (mã trạng thái, CORS, host `slot.url`).
- ≥ 2 mã lỗi UI phân biệt "không với tới kho lưu trữ" (fetch lỗi mạng/CORS) và "file không hợp lệ" (HTTP 4xx/policy), mỗi mã một test.
- Test đỏ trước khi sửa, xanh sau.
- `git grep` không có log chứa `slot.url`/`fields`/khóa.
- `.env.example` + `deploy/` mô tả đủ `STORAGE_*` production.
- Chủ dự án xác nhận upload logo thật trên server.

## 3. S21-03 Sidebar: logo + chọn cơ sở

**Hiện trạng.** `apps/web/components/app/sidebar.tsx:113-143` (`aside` rộng 236 px, 212 px ở 761–1350 px): link logo `:114-126`, ô `size-10` chữ cái đầu `:128-133`, `tenantName` `:135`, `<BranchSelector` `:136`; mục menu `min-h-11` `:76`. `apps/web/components/app/branch-selector.tsx:24-34`: nhãn cạnh select, `max-w-48`, `h-11`. Khối hiện tại thiếu thứ bậc, nhãn dính sát ô chọn.

**Tiêu chí:**

- Sidebar 236 px và 212 px không tràn ngang (`scrollWidth <= clientWidth` trong test).
- Khoảng cách nhãn/ô chọn ≥ 8 px (không dính); mục menu chạm được ≥ 44 px.
- Tên spa dài cắt bằng `truncate` + `title`; ô chọn cơ sở là nút + menu (D5), hiện ô tìm khi ≥ 8 cơ sở.
- Test 4 ca: một cơ sở (không có menu đổi), nhiều cơ sở, tên dài, thiếu logo (chữ cái đầu).
- `git grep` không còn màu viết cứng (`#[0-9a-f]{6}`, `teal-`) trong `sidebar.tsx` và `branch-selector.tsx`.
- Đổi cơ sở và quyền thấy cơ sở không đổi; test cũ xanh.
- Ảnh 1280/390 sáng/tối đính PR.

## 4. S21-04 "Lịch của tôi" gọn

**Hiện trạng.** `apps/web/components/my-day/my-schedule-section.tsx:47` (`buildScheduleRows`), `:93` mỗi ngày một dòng `noShiftDay`, `:105-128` danh sách "Yêu cầu nghỉ".

**Tiêu chí:**

- 7 nút ngày T2–CN, có chấm kèm `aria-label` khi ngày có ca/lịch hẹn; ngày chọn mặc định = hôm nay (`Asia/Ho_Chi_Minh`).
- Cửa sổ vẫn 14 ngày; nút tuần trước/sau vô hiệu ở biên.
- 14 ngày trống → ≤ 1 dòng tóm tắt (không 14 dòng); chuỗi ≥ 3 ngày liền trống gộp "16–29/12: không có ca".
- "Yêu cầu nghỉ" nằm trong vùng chi tiết cạnh ca; mobile một cột ở 390 px.
- Test 4 ca: không ca, ca rải rác, ca nhiều ngày, hôm nay có lịch hẹn.
- Dữ liệu/API/phạm vi quyền (chỉ của chính người dùng) không đổi; `apps/web/test/my-day-page.test.tsx` xanh.

## 5. S21-05 Màu thương hiệu — một giá trị chung

**Hiện trạng.** `apps/web/components/settings/tenant-form.tsx:5,39,48,99`: 8 radio `BRAND_COLORS`, lưu `settings.brandColor`. `packages/shared/src/api-contracts.ts:73-84,93,123`: enum 8 tên. `apps/web/lib/theme/brand-colour.ts:40` + `apps/web/lib/generated/brand-colors.ts:3-16`: bảng dựng sẵn; mặc định light `#a53c75` (`:4`); 7 tên có `brandShadeByColour` (`:8-16`), `pink` chưa có dòng riêng → map `#a53c75` (**cần xác minh khi code**). Cổng khách: `apps/web/components/settings/portal/brand-form.tsx:69,132-135,154-180` (kiểm hex, thông báo `darkened`, ô palette + hex); `packages/shared/src/portal.ts:59` (`darkenForWhiteText` → `{color, darkened}`); `packages/shared/src/portal-palette.ts:36-38` (`brandPalette`).

**Ánh xạ 8 tên → hex** (từ `brandShadeByColour[*].light` và `brandColors.light.brand`):

| Tên | Hex | Tên | Hex |
| --- | --- | --- | --- |
| `teal` | `#087970` | `red` | `#af3c3a` |
| `emerald` | `#0c7d48` | `amber` | `#915c08` |
| `blue` | `#1f68bc` | `slate` | `#626975` |
| `violet` | `#7152b5` | `pink` | `#a53c75` (mặc định hiện tại) |

**Tiêu chí:**

- Test shared: hex hợp lệ/không; tương phản trắng ≥ 4.5:1 sau làm tối; 8 tên cũ → hex.
- Test API 4 ca quyền: Chủ sở hữu/Quản lý đổi được; Sale/KTV 403; tenant khác 404; dữ liệu cũ đọc ra hex.
- Audit ghi mỗi lần đổi cấu hình; quyền/phạm vi như cũ.
- Một component chọn màu dùng chung cho `tenant-form` và `brand-form` (không chép mã).
- Web áp màu ngay vào sidebar/nút; `make gen` sạch; không migration; ảnh sáng/tối.
- Nếu Q-87 chọn (b): hai giá trị riêng (nhân viên/khách), vẫn dùng cùng một component.

## 6. S21-06 Cổng khách đổi màu không ăn

**Hiện trạng.** `apps/customer-web/components/brand-scope.tsx:9,36-37` (`usePublicHome` → `paletteFor(home.data?.spa.primaryColor)`); `apps/customer-web/app/globals.css:580` (`.khach-brand[data-tenant-brand]`); `apps/api/src/modules/portal/public/portal-public.service.ts:96` (`primaryColor: settings.primary_color`). Đường dẫn task ghi `apps/customer-web/lib/portal/public.ts` **không tồn tại**; thật là `apps/customer-web/lib/portal/public.tsx:107` (`usePublicHome`). Ba nghi vấn (cache `usePublicHome`/service worker; màu viết cứng thay `--color-brand*`; `home` trả giá trị cũ), **chưa tái hiện**.

**Tiêu chí:**

- Test đỏ ghi lại ca lỗi trước khi sửa rồi xanh (`brand-scope.test.tsx` + test cache/home).
- Đổi màu → app khách đổi không cần tải lại tay (test hồi quy).
- `make customer-web-test` xanh.
- Ảnh trước/sau 390 sáng/tối; không gọi Zalo/push thật; thiết bị thật nếu cần do chủ dự án xác nhận.
- Không chạm auth/phiên khách S11, tab "Đơn hàng" S20-04.

## 7. Bất biến

Tài liệu này docs only, không đổi bất biến nào trong `CLAUDE.md`. Đổi màu vẫn là đổi cấu hình tenant có audit, quyền và phạm vi như cũ; object logo vẫn khóa `tenants/<tenant_id>/`; không log URL ký/khóa.

## 8. Đối chiếu `S21.md` với mã

| Chỗ ghi trong task/scout | Thực tế trên `dev` | Ghi chú |
| --- | --- | --- |
| `apps/customer-web/lib/portal/public.ts` | `apps/customer-web/lib/portal/public.tsx:107` | File `.ts` không tồn tại; S21-06 sửa theo `.tsx`. |
| `settings/portal/brand-form.tsx` | `apps/web/components/settings/portal/brand-form.tsx:69,132-135,154-180` | Số dòng gần đúng; dùng số đã kiểm. |
| `sidebar.tsx:116-136` | `apps/web/components/app/sidebar.tsx:113-143` (BranchSelector `:136`) | Khối brand trải rộng hơn vùng scout. |
| 8 màu cũ có bảng shade | 7 tên trong `brandShadeByColour`; `pink` dùng `brandColors.light.brand` `#a53c75` | Cần xác minh khi code S21-05. |
| Hai nơi hai giá trị hiện tại | App nhân viên mặc định `#a53c75`; portal mặc định `#b6457f` (`portal-palette.ts:3`) | D1 chọn một giá trị chung. |
| Wireframe S21-01b | `sidebar-brand.md`, `my-schedule.md`, `brand-colour.md` chưa tạo | Việc của S21-01b. |
| `brand-scope.test.tsx` | Chưa có trong repo | S21-06 tạo mới. |

## 9. Việc chờ chủ dự án

- Q-87 còn **Mở**: chốt (a) hay (b) cho màu thương hiệu.
- Xác nhận upload logo thật trên server (S21-02).
- Duyệt wireframe S21-01b: `sidebar-brand.md`, `my-schedule.md`, `brand-colour.md`.
