# Báo cáo cổng §14: kiểm thử phân quyền S1 (S1-22)

Trạng thái: **đã được chủ dự án xác nhận ngày 02/11/2026** (`sprint-plan.md`: "kiểm thử phân quyền đạt" = S1-22 xanh + chủ dự án xác nhận báo cáo này). Ngày lập: 01/11/2026. Mọi test chạy trong `make test` (Compose Postgres/Redis/MinIO), không gọi dịch vụ ngoài, không gọi Zalo.

## 1. Kết quả tóm tắt

| Nhóm                                            | PR   | File test                                              | Số test | Kết quả |
| ----------------------------------------------- | ---- | ------------------------------------------------------ | ------- | ------- |
| Ma trận endpoint × user × 4 ca                  | #328 | `apps/api/test/rbac/permission-matrix.test.ts`         | 114     | xanh    |
| Chống leo thang quyền                           | #330 | `apps/api/test/rbac/permission-escalation.test.ts`     | 7       | xanh    |
| Cách ly tenant                                  | #332 | `apps/api/test/rbac/permission-isolation.test.ts`      | 72      | xanh    |
| Cách ly host nền tảng + quyền DB `spa_platform` | #333 | `apps/api/test/rbac/permission-host-isolation.test.ts` | 97      | xanh    |

`make test` đầy đủ (178 file Vitest, test-sql, catalog, migrate-gate) và `make lint` xanh trên đầu chuỗi PR. **Không phát hiện lỗ hổng API** (không route thiếu quyền, không rò chéo tenant) trong các ca trên.

## 2. Ma trận (#328)

- **46 route tenant** lấy tự động từ metadata của app Nest đang chạy (`@RequirePermission` / `@Authenticated` / `@Public`): 39 route bảo vệ, 7 công khai. Route Super Admin (`/platform/*`, 3 route) thuộc nhóm cách ly host (mục 5).
- **7 user fixture** (tenant A, 2 cơ sở Q.1 và Q.3): Chủ sở hữu, Quản lý Q.1, Bác sỹ, Sale Q.3, KTV Q.1, user nhiều cơ sở (Quản lý Q.1 + Sale Q.3), user custom role (`customer.view` assigned); cộng 4 loại phiên chết (không token, token rác, phiên thu hồi, user bị khóa).
- **699 ô** một lần chạy: 156 ca 401, 230 ca 403, 167 ca 2xx/204 (kể cả ngoại lệ có chủ đích), 51 ca 404 ngoài phạm vi, 74 ca 404 tenant khác, 14 ca 404 phiên của người khác, 7 ca công khai.
- Kỳ vọng **không viết tay**: từ metadata route + bảng `permissions.md` §2 (parse theo tên cột) + phạm vi gán của user (§4). Route mới không có dòng trong `support/permission-specs.ts` thì test đỏ; dòng thừa cũng đỏ; quyền của route không có trong bảng md cũng đỏ.
- Ca âm: nới một ô của role mặc định (Sale có `tenant.settings` all) thì cùng đường kiểm báo đúng hai user có role Sale (Sale và user nhiều cơ sở).
- Ghi sổ từng ô: `PERMISSION_MATRIX_OUT=<file>` (JSON).

## 3. Chống leo thang (#330)

Oracle: hàm thuần `canAssign` / `canGrantRole` (`packages/shared`) nạp quyền hiệu lực tính từ `permissions.md`, không đọc lại từ DB đang test. Request phải trả đúng status và mã lỗi.

| Đường API                      | Tổ hợp                                                               | Ca           |
| ------------------------------ | -------------------------------------------------------------------- | ------------ |
| `POST /users`                  | 7 actor × 9 role (5 hệ thống, custom, 3 custom leo thang) × 3 vị trí | 210          |
| `PUT /users/:id/branch-roles`  | cùng tập, thêm role cạnh Sale Q.1 của nhân viên                      | 140          |
| `POST /roles`                  | 7 actor × mọi cặp (quyền, phạm vi) hợp lệ của danh mục + 2 gói trộn  | 455          |
| `PATCH /roles/:id`             | role chưa gán / gán ở Q.1 / gán toàn chuỗi × mẫu quyền × 7 actor     | 266          |
| `PATCH`/`DELETE` role hệ thống | 7 actor × 5 role                                                     | 70 (35 + 35) |

Bất biến độc lập với oracle: chỉ Chủ sở hữu nhận được role owner; Bác sỹ, Sale, KTV, custom không bao giờ thành công; Quản lý không cấp `customer.export`, không cấp toàn chuỗi, không tạo grant `:all`; không ai tạo role có `channel.connect`. Ca âm: Sale được nới `user.manage` trong DB thì request trả 201 trái với bảng md.

## 4. Cách ly tenant (#332)

Với mọi route và user của A (tenant B provision đầy đủ): danh sách/singleton không chứa id hay tên của B; bản ghi B (path và body) chỉ 403/404 và **vân tay 11 bảng của B không đổi**; token A trên host B và token B trên host A đều 401 ở 39 route bảo vệ.

## 5. Cách ly host nền tảng (#333)

- Route tenant trên `PLATFORM_HOST`: 404 (probe miễn). Route `/platform/*` trên host tenant: 404 với mọi loại token.
- Route nền tảng bảo vệ: 401 với không token, token rác, **token tenant**, phiên nền tảng thu hồi. Token nền tảng sống trên 39 route bảo vệ của host tenant: 401. Đối chứng dương: token nền tảng sống được phục vụ ở host nền tảng.
- DB: quyền `spa_platform` trên bảng có `tenant_id` đúng danh sách `erd.md` §2 (SELECT `subscriptions`, `tenant_domains`, `tenants`; INSERT `subscriptions`, `tenant_domains`; UPDATE `subscriptions`, `tenants`; DELETE `tenant_domains`); đọc `users`, `user_credentials`, `roles`, `user_sessions`, `audit_logs` bị từ chối (cả khi đặt tenant); không superuser, không BYPASSRLS, không sở hữu bảng.

## 6. Bất biến khác của phạm vi S1-22

| Bất biến                                 | Bằng chứng                                                                                                                              | Ghi chú                             |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Role owner / hệ thống bất biến           | #330 (PATCH/DELETE 7 actor × 5 role) và `rbac/roles-update-http`, `roles-delete-http`                                                   |                                     |
| Luôn còn ≥ 1 chủ sở hữu, kể cả đồng thời | `user/staff-concurrency.test.ts` (LAST_OWNER, hai chủ bước xuống song song, đua với khóa)                                               | test có sẵn từ S1-13, không lặp lại |
| `channel.connect` không cấp được         | #330 (không ai tạo role có `channel.connect`; 422)                                                                                      |                                     |
| Quyền nhạy cảm mặc định tắt ở Sale/KTV   | ma trận #328 đọc thẳng bảng md; `packages/shared/src/system-role-templates.test.ts` so từng ô template với bảng                         |                                     |
| Đổi quyền xóa cache ngay                 | `rbac/permission.guard.test.ts` ("a committed permission change is observed by the very next request"), `rbac/permission-cache.test.ts` | test có sẵn từ S1-08                |

## 7. Ca bị bỏ qua hoặc nới, và lý do

1. `POST /tenant/logo`: ca "được phép" trả `400 LOGO_INVALID` (qua cổng quyền) vì thành công đầy đủ cần đối tượng đã tải lên MinIO; kiểm riêng ở `tenant/branding-http.test.ts`. Việc làm ra 2xx thật trong ma trận ở issue #329 (`follow-up`).
2. Route Super Admin của danh sách, chi tiết, tạo tenant, tên miền, gói, tạm ngưng/kích hoạt lại và `GET /platform/plans` nay đã mount (#350) và được phủ bởi bộ test sinh từ metadata; cách ly host quét cả các route này.
3. Route nhật ký thao tác (`GET /api/audit-logs`, `audit.view`, #339) nay đã mount và được ma trận phủ như mọi route tenant khác.
4. Cách ly host được kiểm ở tầng ứng dụng (TenantMiddleware, AuthGuard); cấu hình Caddy/host thật ở production thuộc kiểm thử triển khai, ngoài S1-22.
5. Chưa kiểm: phản hồi realtime/WebSocket và Web Push theo quyền (chưa có ở S1; thuộc S2 CH/INB).

## 8. Cách chạy lại và chứng minh test đỏ khi sai

- `make test` (hoặc `docker compose run --rm tools npx vitest run apps/api/test/rbac/permission-*.test.ts`).
- Thêm route không khai quyền: test phủ route ở #328 đỏ. Nới một ô role mặc định: ca âm ở #328 và #330 chứng minh oracle bắt được.

## 9. Xác nhận của chủ dự án

- [x] Chủ dự án đã đọc và xác nhận báo cáo (02/11/2026, nhắn trong phiên cook S1: "xác nhận báo cáo cổng §14"); cổng "kiểm thử phân quyền đạt" (brief §14) của S1 đóng.
