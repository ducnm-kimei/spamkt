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
