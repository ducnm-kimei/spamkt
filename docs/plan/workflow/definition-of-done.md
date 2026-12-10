# Definition of Done và quy ước code

Trạng thái: đã duyệt · Cập nhật: 2026-11-08 (§7: PR giao diện so với demo; 2026-11-07 S2-21d: luật đường nối giữa service, việc chuyển ra khỏi task, dẫn chứng file:dòng; chờ chủ dự án duyệt)

Một task chỉ được coi là **xong** khi thỏa **mọi** mục dưới đây. Agent thực thi tự kiểm trước khi mở PR; Claude điều phối kiểm lại khi review (`agent-workflow.md`). Thứ tự ưu tiên khi mâu thuẫn: bất biến trong `CLAUDE.md` > skill dự án > `architecture.md` > tài liệu này > skill bên thứ ba.

## 1. Chức năng

- [ ] Đáp ứng đủ **tiêu chí xong** của task trong `docs/plan/tasks/<sprint>.md` và tiêu chí nghiệm thu của story liên quan.
- [ ] Không làm gì ngoài phạm vi task. Phát hiện việc cần làm thêm thì ghi vào phần "Việc phát sinh" của PR, không tự làm.
- [ ] Không vi phạm bất biến nào trong `CLAUDE.md`. Task chạm vùng nhạy cảm (mục 6) phải dùng đúng skill dự án tương ứng.
- [ ] **Không âm thầm cắt phạm vi kiểm chứng** (S2-21d, `.cook2/S2/OWNER-REPORT.md` mục 12): test hay mục nghiệm thu nào bị chuyển ra khỏi task (hoãn, đổi sang task sau, bỏ vì khó dựng) phải thành **task trong `docs/plan/tasks/<sprint>.md` hoặc issue GitHub có số** trước khi task được đánh `done`; PR ghi số task/issue đó.
- [ ] **Kế hoạch dẫn chứng bằng `file:dòng`:** prompt lập kế hoạch hoặc plan nói "đã có đường X" (hàm, luồng, stream, lệnh) phải trích `đường/dẫn/file.ts:dòng` của chỗ đó trên nhánh gốc. Không trích được thì coi là chưa có và ghi vào plan là việc phải làm.
- [ ] Theo `engineering-rules.md`: mọi khẳng định "xong / xanh / đã sửa" có lệnh và kết quả chạy trên head cuối (skill `verification-before-completion`); bước không chạy được ghi rõ lý do.

## 2. TypeScript (chung)

- [ ] `strict: true`; không `any` ngầm; `any` tường minh hoặc `@ts-expect-error` phải có lý do ngay bên cạnh.
- [ ] ESLint + Prettier sạch (`make lint`). Không tắt rule bằng `eslint-disable` nếu không ghi lý do.
- [ ] Dữ liệu từ bên ngoài (request, env, payload job, sự kiện Zalo) kiểm bằng **zod** tại biên; schema dùng chung đặt ở `packages/shared`.
- [ ] Cấu hình chỉ đọc qua module config (env kiểm bằng zod, báo lỗi rõ khi thiếu biến bắt buộc); không đọc `process.env` rải rác.
- [ ] Log bằng **pino** dạng JSON; luôn kèm `requestId`, `tenantId` khi có. **Không log cookie Zalo, token, mật khẩu, SĐT đầy đủ, dữ liệu da/sức khỏe, nội dung tin nhắn.**
- [ ] Lỗi nghiệp vụ là class lỗi có `code` ổn định; không nuốt lỗi; không `throw` chuỗi.
- [ ] Phụ thuộc mới: phiên bản ổn định, pin chính xác cho `zca-js`; giấy phép tương thích (MIT/BSD/Apache-2.0/ISC/MPL); ghi lý do trong PR nếu là thư viện lớn.

## 3. Backend (NestJS) và database

- [ ] Bố cục theo `architecture.md` §3: `apps/api/src/modules/<module>` (controller, service, repository), `apps/api/src/platform/*` cho hạ tầng dùng chung.
- [ ] Truy cập dữ liệu tenant **chỉ** qua `withTenant(tenantId, (tx) => …)`. Không dùng pool/`db` trực tiếp ngoài `apps/api/src/platform/db`.
- [ ] Schema Drizzle ở `apps/api/src/db/schema`; migration SQL sinh bằng drizzle-kit rồi **bổ sung tay** RLS trong **cùng file**: `ENABLE` + `FORCE ROW LEVEL SECURITY`, policy, `GRANT` tường minh cho `spa_app` trên từng bảng. Có cách hoàn tác (migration down hoặc ghi rõ trong PR).
- [ ] Unique index và FK tổng hợp bắt đầu bằng `tenant_id`.
- [ ] Bảng append-only (`audit_logs`, `stock_movements`, `appointment_status_history`): không có `updated_at`, `REVOKE UPDATE, DELETE` khỏi `spa_app`, kèm trigger chặn sửa.
- [ ] Cột nhạy cảm dùng hậu tố `_enc` và đi qua `apps/api/src/platform/crypto`.
- [ ] Schema khác `erd.md` thì cập nhật `erd.md` trong cùng PR.
- [ ] Migration theo skill `db-migration`: an toàn khi mọi migration đang chờ chạy chung **một** transaction (không dùng giá trị enum vừa `ADD VALUE`, không `CONCURRENTLY`), đúng thứ tự journal, không sửa migration đã merge, có cách hoàn tác; kiểm bằng `make migrate` trên DB đã có migration cũ rồi toàn bộ `make test`.
- [ ] Job BullMQ: payload có `tenantId`, kiểm bằng zod; worker chạy job trong `withTenant`; job idempotent (chạy lại không sinh trùng).

## 4. API

- [ ] OpenAPI sinh từ code (`@nestjs/swagger`), file `apps/api/openapi.json` được commit; `make gen` sinh lại client TS cho web; CI kiểm không lệch.
- [ ] Mỗi endpoint khai báo quyền cần thiết bằng decorator `@RequirePermission('module.action')` theo `permissions.md`; guard kiểm quyền + phạm vi ở server.
- [ ] Lỗi trả `application/problem+json` (RFC 9457) có `code` ổn định để frontend dịch; không trả stack trace hay thông điệp SQL.
- [ ] Thiếu quyền chức năng → 403; bản ghi ngoài phạm vi hoặc tenant khác → 404.
- [ ] Danh sách phân trang cursor, giới hạn kích thước trang.
- [ ] Sự kiện WebSocket và Web Push chỉ gửi tới user có quyền xem đối tượng đó.

## 5. Test

- [ ] Test xanh: mỗi PR chỉ review rồi merge (chủ dự án chốt 10/12/2026): trước đó chỉ gen + fmt + lint (eslint, format, typecheck), cộng `make migrate` + catalog gate khi chạm migration; người viết code vẫn viết test cho phần mình đổi; cổng task nhẹ (`task-gate.sh`, 24/11/2026 như workshopman-crm: gen-check, lint, `migrate` + catalog gate, Vitest đúng các module mà commit của task đã đổi, web-check; đỏ chỉ đánh dấu task đỏ, không đóng băng `dev`) xanh thì task `done` ngay (`mark-done.sh`); `test-sql`, bộ `isolation`/`rbac`, toàn bộ `make test`, build image và E2E (`smoke-zalo`, `e2e-zalo`, `e2e-khach`) ở cổng sprint (`sprint-gate.sh`, đỏ thì sprint chưa đóng; `dev` không đóng băng từ 07/12/2026) (từ 10/11/2026 không chạy local CI cho từng PR). Không test nào gọi mạng ra ngoài: Zalo dùng `FakeChannel`, Web Push dùng giả lập.
- [ ] Test tích hợp dùng Postgres và Redis của Compose (không testcontainers), mỗi test dữ liệu riêng, không phụ thuộc thứ tự chạy.
- [ ] **Mỗi repository/endpoint mới** có đủ 4 ca: đúng quyền trong phạm vi → OK; thiếu quyền → 403; ngoài phạm vi → 404; tenant khác → không thấy (`permissions.md` §8).
- [ ] Logic thuần (rate limit, tính khung giờ trống, máy trạng thái lịch hẹn, quy tắc campaign, chống leo thang quyền) có test dạng bảng.
- [ ] **Đường nối giữa service** (Redis stream, pub/sub, IPC, khóa lệnh/khóa trạng thái trong Redis): thay đổi ở một đầu phải có test chạy **producer thật vào consumer thật** (ví dụ tiến trình con thật của gateway ghi vào stream mà `CoreStreamConsumer` thật đọc), không chỉ test mỗi đầu với bản giả của đầu kia. Diff chạm đường nối Zalo (`apps/zalo-gateway/`, `apps/api/src/modules/channel/`, `apps/api/src/modules/chat/`, `apps/api/src/platform/queue/worker.module.ts`, `packages/shared/src/messaging.ts`, `zalo-streams.ts`, `channel-accounts.ts`; danh sách gốc: `scripts/smoke-zalo.sh --seams`) thì `make smoke-zalo` xanh (chạy ở cổng sprint; `verify.sh` chỉ chạy khi bật `COOK2_PHASE_VERIFY=1`).
- [ ] Luồng tin nhắn: test chống trùng (cùng `zalo_msg_id` hai lần → một bản ghi) và test xử lý lỗi không mất sự kiện.
- [ ] Sửa lỗi thì có test tái hiện lỗi trước, đã thấy đỏ đúng vì lỗi đó; logic thuần và 4 ca phân quyền viết test trước (skill `test-driven-development`). PR sửa lỗi nêu nguyên nhân gốc, không chỉ triệu chứng (skill `systematic-debugging`).
- [ ] Không mock Postgres/RLS/Redis/BullMQ; không thêm method chỉ để test vào code production; không khẳng định trên hành vi của mock khi khẳng định được trên kết quả thật.
- [ ] Không `it.skip`, `it.only`, `describe.skip` trong code merge.

## 6. Vùng nhạy cảm và mức rủi ro

Mức rủi ro của PR do CI tự gắn (`risk:R0…R3`, `agent-workflow.md` §6), không do agent tự khai. PR `risk:R3` luôn chờ chủ dự án; PR `risk:R2` chỉ tự merge khi hai đánh giá Claude độc lập cùng đồng ý.

Khi làm trong các vùng sau, phải dùng đúng skill dự án và gắn nhãn `needs-owner`:

| Vùng | Dấu hiệu | Skill phải dùng |
| --- | --- | --- |
| Cách ly tenant, RLS, phạm vi dữ liệu | `platform/db`, migration có `POLICY`, repository nhận `Scope` | `tenant-data` |
| Xác thực, phiên, phân quyền, custom role | `modules/auth`, `modules/rbac`, `role_permissions` | `tenant-data` |
| Mã hóa, dữ liệu nhạy cảm | `platform/crypto`, cột `_enc`, dữ liệu da/sức khỏe, SĐT đầy đủ | `tenant-data` |
| Audit log, outbox | `modules/audit`, bảng append-only | `tenant-data` |
| Kênh Zalo, phiên, nhận tin | `apps/zalo-gateway`, `modules/channel` | `zalo-channel` |
| Gửi tin, hàng đợi gửi, campaign | `modules/chat` (outbound), `modules/campaign`, rate limiter | `zalo-channel` |

## 7. Frontend (Next.js PWA)

- [ ] Mobile-first cho chat và lịch cá nhân; desktop cho quản lý lịch, campaign, báo cáo.
- [ ] Chuỗi hiển thị qua i18n (tiếng Việt mặc định), không viết cứng trong component.
- [ ] Gọi API qua client sinh từ OpenAPI và TanStack Query; không gọi `fetch` tay tới endpoint nghiệp vụ.
- [ ] Màu chỉ dùng token (Tailwind theme / CSS variables); `make web-check` xanh.
- [ ] SĐT hiển thị qua component che số theo quyền; không tự format SĐT đầy đủ.
- [ ] Bàn phím dùng được, focus rõ, nút chỉ có icon có nhãn.
- [ ] **Theo demo đã duyệt** (`docs/design/demo/`, chủ dự án 08/11/2026): PR đổi giao diện đính ảnh chụp màn đã đổi ở 1280 px và 390 px (sáng và tối khi màn có chế độ tối) cạnh trang demo tương ứng trong thân PR, hoặc ghi lý do lệch (mục (C) của `docs/plan/reports/ui-demo-gap.md`, bất biến, quyết định `Q-xx`); màn không có trong demo thì dùng cùng token/component/khung app và ghi "không có trong demo".

## 8. Commit và PR

- [ ] Nhánh: `<sprint>/<task-id>-<mô-tả-ngắn>`, ví dụ `s0/S0-02-with-tenant`, tạo từ `dev` mới nhất.
- [ ] Commit theo Conventional Commits, tiếng Anh, có dòng `Co-Authored-By` theo cấu hình phiên.
- [ ] PR vào **`dev`**, dùng mẫu `.github/pull_request_template.md`, tiêu đề `S0-02: <mô tả>` (PR con: `S0-02a: …`).
- [ ] **PR nhỏ:** ≤ 15 file và ≤ 600 dòng viết tay (không tính test, file sinh tự động, lockfile; không bao giờ cắt test để vừa giới hạn); chỉ một việc. Vượt thì tách PR nối tiếp (`agent-workflow.md` §2a).
- [ ] **Mô tả PR đủ để review không cần hỏi lại:** tóm tắt, cách review, đã kiểm chứng, rủi ro và cách hoàn tác, file sinh tự động.
- [ ] Kiểm chứng của phase xanh trên head cuối, ghi trong mục "Đã kiểm chứng" (cổng task xanh khi là PR cuối của task); review bằng skill `code-review` không còn phát hiện mức nghiêm trọng chưa xử lý. Phát hiện được kiểm trên code trước khi sửa (skill `receiving-code-review`).
- [ ] Đổi `deploy/docker/`, `package.json`/lockfile, `tsconfig*` hoặc thêm thư mục mà runtime import: `make build-images` xanh (local CI chỉ build web, không build image production).
- [ ] Merge kiểu **squash**, xóa nhánh sau khi merge.

## 9. Tài liệu

- [ ] Hành vi khác với story/ERD/kiến trúc → cập nhật tài liệu trong cùng PR, hoặc ghi rõ trong PR là cần chủ dự án quyết.
- [ ] Thêm lệnh `make` mới → cập nhật `docs/plan/workflow/commands.md`; chỉ sửa tóm tắt "Lệnh phát triển" trong `CLAUDE.md` khi ý chính đổi.
- [ ] Đánh dấu trạng thái task trong `docs/plan/tasks/<sprint>.md`.
