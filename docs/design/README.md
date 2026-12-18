# Thiết kế giao diện: bản demo đã duyệt

`docs/design/demo/` là mã nguồn của bản demo bấm được **"spamkt — Demo Lavender Spa & Clinic"** mà chủ dự án đã duyệt (artifact: https://claude.ai/artifact/TNHnGnWarhmns5v7gC5DPQ). Đây là **chuẩn hình ảnh** cho mọi màn hình của `apps/web` từ S3 trở đi: màu, chữ, bo góc, khoảng cách, khung app PC/mobile, bố cục từng màn và câu chữ tiếng Việt. Đối chiếu từng màn với sản phẩm hiện tại: `docs/plan/reports/ui-demo-gap.md`.

## Không phải mã sản phẩm

- **Toàn bộ dữ liệu là giả** (một spa mẫu, 60 khách, 25 hội thoại…). Không backend, không API, không Zalo, không Web Push thật; trạng thái lưu `localStorage` của trình duyệt.
- Phân quyền trong demo chỉ minh họa trải nghiệm (đổi "vai trò demo" ở topbar). Sản phẩm thật kiểm quyền và phạm vi **ở server** (`CLAUDE.md` bất biến 1–3); demo không bao giờ là lý do để nới quyền, hiện SĐT đầy đủ, hiện dữ liệu da/sức khỏe hay nội dung push trên màn hình khóa.
- Demo có cả màn ngoài phạm vi Phase 1 (bán sản phẩm, thu tiền, kho đầy đủ, báo cáo doanh thu). Danh sách **không áp dụng** ở mục (C) của `docs/plan/reports/ui-demo-gap.md`.
- Không import từ `apps/` hay `packages/`, không thuộc npm workspaces, bị bỏ qua bởi ESLint (`eslint.config.mjs`), Prettier (chỉ chạy trên `apps/`, `packages/`), Vitest gốc và `make web-check`. Không sửa mã trong thư mục này để "sửa lỗi" sản phẩm; bản demo mới (nếu chủ dự án duyệt lại) thay nguyên thư mục trong một PR riêng.

## Chạy trong Docker

Repo không chứa `node_modules` và `dist/` của demo (đã có trong `docs/design/demo/.gitignore`). Lần đầu cần mạng để cài gói theo `package-lock.json`. Chạy tại thư mục `docs/design/demo/`:

```sh
docker run --rm -it -p 5173:5173 -v "$PWD:/app" -w /app \
  node:24-alpine sh -c 'npm ci && npm run dev -- --host 0.0.0.0'
```

Mở `http://localhost:5173`. Kiểm TypeScript, kiểm logic mẫu (`scripts/verify.mjs`) rồi build:

```sh
docker run --rm -v "$PWD:/app" -w /app node:24-alpine \
  sh -c 'npm ci && node node_modules/typescript/bin/tsc -p tsconfig.json && node scripts/verify.mjs && npm run build'
```

Xóa `node_modules/` và `dist/` sau khi xem (không commit). Cách bấm thử, kịch bản demo 5 phút và danh sách đường dẫn: `docs/design/demo/README.md` (viết cho bản gốc có sẵn `node_modules` ARM64; trong repo dùng lệnh trên).

## Dùng làm chuẩn khi làm task giao diện

- Màn nào có trong demo thì task phải ghi trang demo tương ứng (ví dụ `docs/design/demo/src/pages/Chat.tsx`) và PR đính ảnh chụp 1280 px và 390 px cạnh demo (`docs/plan/workflow/definition-of-done.md`).
- Token màu: `docs/design/demo/src/index.css` (khối `@theme` và hai khối tối). Sản phẩm giữ token ở `apps/web/app/globals.css`, không chép mã hex.
- Khi demo khác user story / wireframe về **nghiệp vụ** (trạng thái, quyền, dữ liệu), nghiệp vụ theo story và bất biến; demo chỉ quyết định **cách trình bày**.

## S18: đối chiếu màn mới bằng ảnh

| Màn | Route ui-shots | Trong demo? |
| --- | --- | --- |
| Đặt lịch công khai, giờ cụ thể | `dat-lich-gio-chinh-xac` | Không |
| Form lịch hẹn của nhân viên, giờ cụ thể | `lich-hen-form-gio-chinh-xac` | Không |
| Chọn tay khách trong segment | `campaign-segment-chon-tay` | Không |
| Cài đặt đặt lịch (accordion, kỹ năng, giờ cụ thể và đặt trùng) | `cai-dat-dat-lich`, `cai-dat-dat-lich-ky-nang`, `cai-dat-dat-lich-nang-cao` | Không |
| Trang chủ | `tong-quan` | Có (`#/`) |
| Lịch làm việc, lịch hẹn theo tuần (gồm agenda mobile) | `lich-lam-viec-ngay`, `lich-lam-viec-tuan`, `lich-lam-viec-nguoi`, `lich-hen-tuan` | Có; agenda mobile không có trong demo |

Chụp ảnh đối chiếu với lệnh:

```sh
make ui-shots ARGS="--routes <ids> --require-auth"
```

Cần stack dev của worktree đã dựng và có dữ liệu (`make ui-shots` từ chối project Compose `spamkt`, nên dùng stack dev của worktree): `make up`, `make migrate`, `SEED_ALLOW=dev make seed`. Trang cần đăng nhập cần đặt `UI_SHOTS_EMAIL` và `UI_SHOTS_PASSWORD` trong môi trường (chủ demo đã kích hoạt; xem `docs/plan/workflow/commands.md` mục ui-shots). Mặc định chụp 1280 px và 390 px, cả chế độ sáng và tối; `--widths` thay thế danh sách mặc định, nên khi chụp lịch dùng `--widths 1280,768,390`.

- Ảnh chụp để trong `.ui-shots/`, không commit vào git.
- PR ghi bảng route × chiều rộng × chế độ màu kèm đường dẫn ảnh cục bộ; `gh` không đính được ảnh nên cách này lệch DoD §7, chủ dự án tự xem hoặc đính ảnh sau.
- Không chụp được bằng ui-shots: hộp thoại xác nhận đặt trùng (kiểm bằng e2e `s4-overlap`).

## S21: đối chiếu giao diện mới bằng ảnh

S21 có giao diện mới: sidebar, Lịch của tôi, màu thương hiệu, cổng khách; ảnh chụp bằng ui-shots.

| Màn | Route ui-shots | Trong demo? | Dữ liệu |
| --- | --- | --- | --- |
| Sidebar (khối logo/thương hiệu + chọn cơ sở, S21-03) | `tong-quan` | Có (`#/`); khối thương hiệu mới không có trong demo | dữ liệu giả của Tổng quan; sidebar lấy tenant và cơ sở từ stack seed (tenant demo có 1 cơ sở nên bộ chọn có thể ở dạng một cơ sở) |
| Lịch của tôi (dải tuần + agenda, gộp ngày trống, S21-04) | `lich-cua-toi` | Không | fixture `shifts`: 10 ngày làm việc từ thứ hai tới, bỏ T7/CN, 1 ngày ngoại lệ, 3 đơn nghỉ, ≥3 ngày trống cuối cửa sổ 14 ngày |
| Cài đặt màu thương hiệu app nhân viên (bảng màu + hex, S21-05c) | `settings` | Có (`#/settings`) nhưng demo không có bộ chọn màu | không fixture: gọi `/api/tenant` thật của stack seed, hiện màu mặc định của tenant demo |
| Bộ chọn màu dùng chung ở cài đặt app khách | `cai-dat-app-khach` | Demo `#/settings` không có tab này | fixture `portalSettingsA` |
| Trang chủ cổng khách theo màu thương hiệu (S21-06) | `khach-cong-trang-chu` | Không (chỉ sản phẩm) | fixture `portalBrandA` (màu `#b6457f`), không cần đăng nhập |

Lệnh:

```sh
make ui-shots ARGS="--routes tong-quan,lich-cua-toi,settings,cai-dat-app-khach,khach-cong-trang-chu --widths 1280,390 --out .ui-shots/s21-07 --require-auth"
```

Mặc định chụp cả sáng và tối; thêm `--only product` nếu chỉ cần ảnh sản phẩm. Chuẩn bị stack như mục S18 phía trên (`make up`, `make migrate`, `SEED_ALLOW=dev make seed`; `UI_SHOTS_EMAIL` và biến môi trường mật khẩu của ui-shots đặt trong môi trường, không ghi vào file).

- Chỉ `khach-cong-trang-chu` chạy được khi chưa có thông tin đăng nhập (`auth: none`); thiếu thông tin thì bỏ `--require-auth` để các route tenant bị bỏ qua thay vì báo lỗi.
- Ảnh ở `.ui-shots/s21-07/` (không vào git); PR ghi bảng route × 1280/390 × sáng/tối kèm đường dẫn cục bộ.
- Màu thương hiệu app nhân viên là một giá trị chung với cổng khách (S21-05, Q-87 mặc định (a)); ảnh `settings` dùng màu mặc định của tenant demo.

## S23: favicon, icon cài app, hướng dẫn cài lại

S23 cho mỗi spa favicon, manifest và icon thông báo theo logo riêng; ảnh chụp bằng ui-shots, ảnh không vào git.

| Màn | Route ui-shots | Trong demo? | Dữ liệu |
| --- | --- | --- | --- |
| Favicon tab của web nhân viên (S23-03a) | `tong-quan` (xem tab trình duyệt) | Không | tenant của stack seed; có logo thì favicon là logo, không thì icon mặc định |
| Favicon tab của `/dat-lich/<token>` | `dat-lich` | Không | fixture lịch hẹn của spa có logo |
| Favicon tab của `/khach/` | `khach-cong-trang-chu` | Không | fixture `portalBrandA`, không cần đăng nhập |
| Màn Cài ứng dụng, có ghi chú icon đã cài đổi chậm (S23-03b) | chưa có route ui-shots (trang `/cai-dat/ung-dung`) | Không | không fixture, stack seed |
| Cài đặt logo, có ghi chú icon đã cài đổi chậm (S23-03b) | `settings` | Có (`#/settings`), demo không có ghi chú | stack seed; cần một logo đã tải lên |

Lệnh: `make ui-shots ARGS="--routes tong-quan,khach-cong-trang-chu,settings --widths 1280,390 --out .ui-shots/s23-03"`. Favicon nằm ở tab nên ảnh chụp trang không thấy; kiểm bằng `make e2e-khach` (đổi logo spa A thì favicon và icon manifest của A đổi, của B không đổi).

- Icon của app đã cài trên điện thoại (màn hình chính, thông báo) chỉ kiểm tay: iOS/Android đổi icon chậm hoặc phải cài lại; không có test tự động.
