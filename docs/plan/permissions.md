# Ma trận phân quyền

Brief: §5 · Trạng thái: nháp (§4–§6, §9 thêm cho S1, chờ duyệt) · Cập nhật: 2026-12-11 (S15-01: §7.13 nhiều cơ sở), 2026-12-01 (S8-01b: §7.10 Kho, §7.11 Mã S8), 2026-11-08

Mô hình RBAC có phạm vi: quyền = `hành động` trên `tài nguyên` trong `phạm vi`. Danh mục quyền do hệ thống định nghĩa (`packages/shared/src/permissions.ts`), tenant chỉ tích chọn và chọn phạm vi.

## 1. Phạm vi dữ liệu

| Scope | Ý nghĩa | Điều kiện truy vấn |
| --- | --- | --- |
| `all` | Toàn tenant | chỉ RLS |
| `branch` | Cơ sở được gán trong `user_branch_roles` | `branch_id = ANY(:userBranchIds)` |
| `assigned` | Khách/hội thoại được chỉ định cho user | `assignee_user_id = :userId` (hoặc bảng phân công) |
| `own` | Dữ liệu do chính user tạo / của chính user | `created_by = :userId` hoặc `user_id = :userId` |

**Khách ở phạm vi `branch` (S15-06, ADR 0003 M6).** Khách không có cột cơ sở (cột `primary_branch_id` đã xóa ở migration 0100, S15-07): khách thuộc cơ sở B khi (a) có lịch hẹn bất kỳ trạng thái tại B, trên chính hồ sơ hoặc trên hồ sơ đã gộp vào nó (`merged_into_id`), hoặc (b) có hội thoại 1-1 trên tài khoản Zalo thuộc danh sách của B (`channel_account_branches`); hội thoại nhóm không tính. Không đọc `primary_branch_id`. Đọc lại mỗi truy vấn, không cache: gỡ tài khoản khỏi danh sách của B có hiệu lực ở truy vấn kế. Bộ lọc cơ sở trên giao diện dùng cùng định nghĩa. Nguồn duy nhất: `customerInBranches` (`apps/api/src/modules/customer/customer-scope.ts`).

## 2. Role mặc định (template hệ thống)

| Quyền | Chủ sở hữu | Quản lý | Bác sỹ | Sale | KTV |
| --- | --- | --- | --- | --- | --- |
| `chat.view`, `chat.send` | all | branch | all | assigned | assigned |
| `chat.assign` | all | branch | — | — | — |
| `chat.queue` (hàng chờ chưa phân công của cơ sở) | all | branch | — | branch | — |
| `chat.recalled.view` (xem nội dung gốc tin bị thu hồi, Q-10) | all | branch | — | — | — |
| `call.answer` (nghe và gọi thoại trong app theo cơ sở; S36-01, Q-108) | all | branch | — | — | — |
| `user.manage`, `role.manage` | all | branch (không vượt quyền mình) | — | — | — |
| `channel.connect` (kết nối/QR/gỡ Zalo; chỉ role hệ thống) | all | branch (kết nối, quét lại trong cơ sở được gán; không gỡ Zalo dùng chung, không sửa danh sách Zalo) | — | — | — |
| `channel.view` (xem sức khỏe kết nối Zalo) | all | branch | — | — | — |
| `customer.view` | all | all | all | assigned | assigned |
| `customer.edit` | all | all | — | assigned | — |
| `customer.clinical.view` (da/sức khỏe) | all | all | all | — | assigned |
| `customer.clinical.note` | all | all | all | — | assigned (ghi chú buổi làm) |
| `customer.phone.full` | all | all | — | — (mặc định tắt) | — (mặc định tắt) |
| `customer.import` (nhập khách từ Excel; Q-66) | all | — (mặc định tắt) | — | — | — |
| `customer.export` | all | — (mặc định tắt) | — | — | — |
| `customer.portal_invite` (cấp mã/QR app khách tại quầy, A4) | all | all | — | assigned | — |
| `customer.portal_code_view` (xem lại 6 chữ số của mã app khách còn hiệu lực, S24-03a; chỉ role hệ thống) | all | all | — | — | — |
| `customer.package` (gói liệu trình, A4) | all | all | — | assigned | — |
| `customer.order` (tạo/hủy đơn dịch vụ, gói của khách; T5) | all | all | — | assigned | — |
| `customer.payment` (ghi thu/đảo thu tại quầy; T5) | all | all | — | assigned | — |
| `customer.refund` (hủy voucher / đóng số dư cấp; S32-07) | all | all | — | — | — |
| `conversation.delete` | all | — | — | — | — |
| `appointment.approve` | all | branch | — | — | — |
| `appointment.create` | all | branch | — | assigned (nháp) | — |
| `appointment.view` | all | branch | own | assigned | own |
| `booking.settings` (cấu hình đặt lịch: dịch vụ, phòng/giường, giờ mở cửa, kỹ năng, cờ trang công khai, mẫu tin; Q-40) | all | branch | — | — | — |
| `portal.settings` (cài đặt App khách hàng, A4) | all | branch | — | — | — |
| `shift.manage` | all | branch | — | — | — |
| `shift.view` | all | branch | branch | branch | branch |
| `shift.register` | — | own | own | — | own |
| `campaign.create`, `campaign.approve` | all | branch | — | — | — |
| `report.view` | all | branch | own | own | own |
| `inventory.view` (bật theo gói kho) | all | branch | all | — | — |
| `inventory.consume` (bật theo gói kho) | all | branch | — | — | assigned (vật tư buổi làm) |
| `inventory.manage` (bật theo gói kho) | all | branch | — | — | — |
| `inventory.cost_view` (bật theo gói kho) | all | branch | — | — | — |
| `tenant.settings`, `subscription.manage` | all | — | — | — | — |
| `audit.view` (xem nhật ký thao tác) | all | — (mặc định tắt, bật được với `branch`) | — | — | — |

Bảng này là nguồn của `SYSTEM_ROLE_TEMPLATES` (`packages/shared/src/system-role-templates.ts`); test đọc bảng này và so từng ô, nên sửa ô nào phải sửa template trong cùng PR. Ô đầu tiên của mỗi cột là phạm vi (`all`/`branch`/`assigned`/`own`) hoặc `—` (không cấp). Role hệ thống là template chỉ đọc (P-01): muốn khác thì nhân bản thành custom role.

## 3. Quy tắc custom role

1. Tenant nhân bản role mặc định rồi tích chọn quyền + phạm vi.
2. **Chống leo thang:** người tạo/sửa role không cấp được quyền hoặc phạm vi lớn hơn của chính mình (so theo từng quyền, thứ tự `own < assigned < branch < all`).
3. Role "Chủ sở hữu" không sửa/xóa được; luôn còn ít nhất 1 user mang role này trong tenant.
4. `channel.connect` chỉ thuộc role hệ thống Chủ sở hữu (`all`) và Quản lý (`branch`), không cấp được cho custom role (cờ `systemOnly`); sửa danh sách Zalo của cơ sở, Zalo mặc định và gỡ Zalo dùng chung cần `all` (ADR 0003 M9).
5. Quyền nhạy cảm (`customer.import`, `customer.export`, `customer.phone.full`, `conversation.delete`, `chat.recalled.view`) mặc định tắt cho Sale/KTV. `customer.clinical.*` là quyền riêng (ghi log mỗi lần xem, cần đồng ý của khách): Sale không có; KTV có phạm vi `assigned` theo brief §5.
6. Mọi thay đổi quyền ghi audit log; cache quyền trong Redis bị xóa ngay.
7. Mỗi quyền chỉ nhận các phạm vi có nghĩa với nó; danh sách nằm cùng danh mục ở `packages/shared/src/permissions.ts` (`scopes`), và schema cấp quyền từ chối cặp quyền/phạm vi không hợp lệ:

   | Phạm vi hợp lệ | Quyền |
   | --- | --- |
   | `all` | `tenant.settings`, `subscription.manage`, `customer.portal_code_view` |
   | `branch`, `all` | `chat.assign`, `chat.queue`, `chat.recalled.view`, `call.answer`, `channel.connect`, `channel.view`, `user.manage`, `role.manage`, `customer.import`, `customer.export`, `customer.refund`, `conversation.delete`, `appointment.approve`, `booking.settings`, `portal.settings`, `shift.manage`, `campaign.create`, `campaign.approve`, `inventory.view`, `inventory.manage`, `inventory.cost_view`, `audit.view` |
   | `assigned`, `branch`, `all` | `chat.view`, `chat.send`, `customer.view`, `customer.edit`, `customer.clinical.view`, `customer.clinical.note`, `customer.phone.full`, `customer.portal_invite`, `customer.package`, `customer.order`, `customer.payment`, `appointment.create`, `inventory.consume` |
   | `own`, `branch`, `all` | `shift.view`, `report.view` |
   | `own`, `assigned`, `branch`, `all` | `appointment.view` |
   | `own` | `shift.register` |

   `own` chỉ dùng khi bản ghi thuộc về chính user (lịch hẹn, ca làm, báo cáo của mình); `assigned` chỉ dùng khi bản ghi được chỉ định cho user (khách, hội thoại, lịch hẹn, buổi làm); thao tác quản lý dừng ở `branch`. Các bộ phạm vi trong bảng trên do cook quyết theo ủy quyền của chủ dự án (24/10), chủ dự án có thể đổi.

   **`chat.send` không rộng hơn `chat.view` (quyết định của chủ dự án 05/11/2026, phương án A, S2-14b2):** endpoint gửi tin kiểm phạm vi `chat.send`, còn hội thoại nhìn thấy được kiểm theo `chat.view`; hai phạm vi không được lệch nhau. Custom role có `chat.send` ở phạm vi S phải có `chat.view` **bao phủ** S, tức `chat.view` ở đúng S hoặc `all` (so theo độ bao phủ, không theo hạng: `assigned` khớp hội thoại được phân công cho user ở **mọi** cơ sở, nên `chat.view` `branch` không bao phủ `chat.send` `assigned`); `chat.send` không kèm `chat.view` là không hợp lệ (`chat.queue` không tính là `chat.view`). API trả 422 `INVALID_GRANT` khi tạo hoặc sửa custom role vi phạm (khi sửa, xét trên toàn bộ danh sách quyền mới, không chỉ phần thay đổi), và 403 `ROLE_ESCALATION` khi gán cho nhân viên một custom role vi phạm (role cũ tạo trước quy tắc). Gỡ role cũ vi phạm vẫn xét leo thang từng quyền như thường. Không áp cho role hệ thống; mọi template ở mục 2 đã thỏa.

   **`audit.view` ở `branch`:** `audit_logs` chưa có `branch_id`. Cho tới khi S1-23 thêm gắn cơ sở cho bản ghi audit và bộ lọc theo cơ sở, API phải coi `audit.view` ở phạm vi `branch` là **không cấp được** (chỉ Chủ sở hữu `all` xem được).

Mục 2 và 3 đã cập nhật theo quyết định của chủ dự án ngày 21/10/2026 (#83, #87): KTV `customer.clinical.*` `assigned`; Bác sỹ `inventory.view`; phạm vi hợp lệ theo từng quyền; `channel.connect` là một quyền, audit ghi rõ kết nối/quét lại/gỡ; thêm `shift.view`. Ngày 1/11/2026 (S1-14h): Quản lý được cấp `shift.register` ở `own` (phương án (a) của chủ dự án); nếu không, Quản lý gán KTV bị 403 ROLE_ESCALATION vì không được cấp quyền mình không có, và `own` là mức tối thiểu không leo thang. Ngày 24/10/2026 (S1-05d): thêm `audit.view` theo P-02 (a) (quyết định của chủ dự án). Các điểm sau do cook quyết theo ủy quyền của chủ dự án (24/10), chủ dự án có thể đổi: tách `inventory.*` thành hai quyền có phạm vi rõ (Chủ sở hữu/Quản lý cả hai quyền ở `all`/`branch`, Bác sỹ `inventory.view` `all`, KTV `inventory.consume` `assigned`); bảng phạm vi hợp lệ ở quy tắc 7. Ngày 02/11/2026 (S2-02): thêm `chat.queue` (P-03 (a)): Chủ sở hữu `all`, Quản lý `branch` (để gán được Sale, như `shift.register`), Sale `branch`, Bác sỹ/KTV tắt; thêm `channel.view` (Q-24 (a)): Chủ sở hữu `all`, Quản lý `branch`, role khác tắt, cấp được cho custom role (khác `channel.connect`). Tenant đã có nhận grant qua migration 0031. Ngày 09/11/2026 (S3-09a, Q-10): thêm `chat.recalled.view` (quyền nhạy cảm, phạm vi `branch`/`all`): Chủ sở hữu `all`, Quản lý `branch`, role khác tắt; cấp được cho custom role theo chống leo thang thường (`chat.view` không bao hàm quyền này, §6); custom role nhân bản trước đó không tự nhận. Tenant đã có nhận grant qua migration 0049. Ngày 15/11/2026 (S4-05a, Q-40 (1a)): thêm `booking.settings` (phạm vi `branch`/`all`): Chủ sở hữu `all`, Quản lý `branch`, role khác tắt; cấp được cho custom role theo chống leo thang thường; custom role nhân bản trước đó không tự nhận. Tenant đã có nhận grant qua migration 0058.

Ngày 07/12/2026 (S10-02a, A4): thêm `portal.settings` (Chủ sở hữu `all`, Quản lý `branch`), `customer.portal_invite` và `customer.package` (Chủ sở hữu `all`, Quản lý `branch`, Sale `assigned`); tenant đã có nhận grant qua migration 0085; custom role không tự nhận; S15-06 đã đổi Quản lý sang `all` (A12, migration 0095).

Ngày 11/12/2026 (S15-06a, ADR 0003 M6 / A12 / M19): Quản lý giữ 7 quyền `customer.view`, `customer.edit`, `customer.clinical.view`, `customer.clinical.note`, `customer.phone.full`, `customer.portal_invite`, `customer.package` ở `all` (xem và phục vụ mọi khách của tenant; dữ liệu da/sức khỏe vẫn cần đồng ý và audit mỗi lần xem; SĐT đầy đủ vẫn audit). `customer.import`, `customer.export` vẫn tắt; `portal.settings`, `channel.connect` giữ `branch`. Tenant đã có nhận qua migration 0095 (dòng `branch` nâng lên `all`, dòng thiếu được thêm); custom role, kể cả bản nhân bản Quản lý, không đổi.

Ngày 16/12/2026 (S19-01, T5): thêm `customer.order` và `customer.payment` (Chủ sở hữu `all`, Quản lý `all`, Sale `assigned`, Bác sỹ/KTV tắt; phạm vi `assigned`/`branch`/`all`); tenant đã có nhận grant qua migration 0106; custom role, kể cả bản nhân bản, không đổi.

Ngày 23/12/2026 (S32-07, V12): thêm `customer.refund` (hủy voucher / đóng số dư cấp; Chủ sở hữu `all`, Quản lý `all`, role khác tắt; quyền nhạy cảm, không system-only; phạm vi `branch`/`all`); tenant đã có nhận grant qua migration 0135; custom role, kể cả bản nhân bản, không đổi. S33-01 dùng lại quyền này.

Ngày 19/12/2026 (S25-01a, Q-89/Q-92): thêm `inventory.cost_view` (Chủ sở hữu `all`, Quản lý `branch`, role khác tắt; quyền nhạy cảm, không system-only; phạm vi `branch`/`all`); tenant đã có nhận grant qua migration 0114; custom role, kể cả bản nhân bản, không đổi.

Ngày 02/01/2027 (S36-01, Q-108, Q-110): thêm `call.answer` (nghe và gọi thoại trong app; Chủ sở hữu `all`, Quản lý `branch`, role khác tắt; không phải quyền nhạy cảm, không system-only, cấp được cho role tùy chỉnh; phạm vi `branch`/`all`, theo cơ sở của cuộc gọi); tenant đã có nhận grant qua migration 0152; custom role, kể cả bản nhân bản, không đổi.

## 4. Quyền hiệu lực (S1, `US-TEN-10`…`US-TEN-18`)

1. **Gán role:** `user_branch_roles (user, branch | null, role)`; `branch_id` null = toàn chuỗi (`erd.md` §4). Cơ sở `archived` và user không `active` không có quyền.
2. **Hợp các gán:** quyền hiệu lực của user với quyền `p` là hợp của mọi gán có `p`. Một gán ở cơ sở B với scope `branch` cho phạm vi "cơ sở B"; gán toàn chuỗi với scope `branch` cho "mọi cơ sở"; scope `all` luôn là toàn tenant; `assigned`/`own` không giới hạn thêm theo cơ sở (đối tượng được chỉ định / của chính mình ở bất kỳ cơ sở nào). Kết quả là một `Scope` (`all` \| tập cơ sở \| `assigned` \| `own`, có thể kết hợp) mà repository dịch thành điều kiện SQL. **Bộ chọn cơ sở trên giao diện chỉ là bộ lọc**, không đổi quyền.
3. **Thao tác lên một nhân viên khác** (`user.manage`): đối tượng nằm trong phạm vi nếu có ít nhất một gán ở cơ sở trong phạm vi (xem, gán/gỡ role ở cơ sở đó). Thao tác ảnh hưởng toàn tài khoản (khóa, mở khóa, tạo link đặt lại mật khẩu, thu hồi phiên, sửa SĐT/email) cần **mọi** gán của đối tượng nằm trong phạm vi, và người thao tác không yếu hơn đối tượng (mục 6). Đối tượng không nằm trọn trong phạm vi (kể cả khi người thao tác chỉ thấy một phần các gán; đối tượng không có gán hoặc có gán toàn chuỗi chỉ thao tác được với phạm vi toàn tenant) → 404 `NOT_FOUND`, theo mục 5 và `CLAUDE.md` bất biến 2; không có mã `USER_OUTSIDE_SCOPE`. Đối tượng nằm trọn trong phạm vi nhưng người thao tác yếu hơn → 403 `ROLE_ESCALATION`.
4. **Cache:** `perm:<tenant>:<user>` (Redis) chứa quyền hiệu lực đã tính; mọi thay đổi role, `role_permissions`, `user_branch_roles`, trạng thái user hoặc cơ sở xóa cache của những user bị ảnh hưởng **sau khi commit**, và request kế tiếp không được dùng giá trị cũ (`US-TEN-17`). Redis lỗi → tính từ DB.

## 5. 403 và 404

| Tình huống | Mã | `code` |
| --- | --- | --- |
| Chưa đăng nhập, token hết hạn, phiên bị thu hồi, tenant `suspended` | 401 | `UNAUTHENTICATED` |
| Thiếu quyền chức năng `module.action` (ở bất kỳ phạm vi nào) | 403 | `PERMISSION_DENIED` |
| Có quyền nhưng vượt khi cấp quyền/role (chống leo thang) | 403 | `ROLE_ESCALATION` |
| Có quyền, bản ghi tồn tại nhưng ngoài phạm vi | 404 | `NOT_FOUND` |
| Bản ghi của tenant khác (RLS không thấy) | 404 | `NOT_FOUND` |
| Route của Super Admin gọi từ host tenant, hoặc ngược lại | 404 | `NOT_FOUND` |

Thân lỗi 404 giống hệt nhau cho "không tồn tại", "ngoài phạm vi", "tenant khác". Danh sách và bộ đếm chỉ tính bản ghi trong phạm vi.

## 6. Chống leo thang (chi tiết quy tắc 3.2)

- **Tạo/sửa role:** với mỗi `(p, s)` trong role mới, người thao tác phải có `p` với phạm vi hiệu lực ≥ `s` (thứ tự `own < assigned < branch < all`; với `branch`, phạm vi của người thao tác phải phủ mọi cơ sở mà role này đang được gán). Quyền `systemOnly` (`channel.connect`) không bao giờ cấp được cho custom role.
- **Gán role cho nhân viên ở cơ sở B:** người thao tác cần `user.manage` phủ B, và mọi `(p, s)` của role phải ≤ quyền hiệu lực của người thao tác **tại B**.
- **Sửa role đang được gán:** người thao tác phải được phép gán role mới đó ở mọi cơ sở nơi nó đang gán.
- **"Không yếu hơn đối tượng":** người thao tác có mọi quyền của đối tượng với phạm vi ≥ (trên các cơ sở liên quan). Chỉ Chủ sở hữu thao tác được với Chủ sở hữu.
- Hàm thuần, test dạng bảng (DoD §5); cùng một hàm dùng cho API, giao diện (ẩn ô không chọn được) và bộ test S1-20.

Theo quyết định chủ dự án 02/11/2026 (S2-02b), khi chống leo thang, quyền đang có `chat.view` ở `branch`/`all` bao hàm `chat.queue` với phạm vi bằng hoặc hẹp hơn tại đúng cơ sở. Áp dụng cho tạo/sửa/gán role và kiểm tra “không yếu hơn”; chỉ mở rộng quyền đang có của người thao tác, không hạ quyền yêu cầu của đối tượng. Không áp dụng ngược, không dùng `assigned`/`own` để phủ hàng chờ cơ sở, không áp dụng cho quyền chỉ dành cho Chủ sở hữu hoặc quyền nhạy cảm.

## 7. (dành cho chi tiết theo module S2+)

### 7.1 Chia khách lạ và hàng chờ "chưa phân công" (chat, S2–S3; quyết định Q-20, 02/11/2026)

Người có `chat.view` ở `branch`/`all` đã xem được hàng chờ trong phạm vi đó (ERD quyết định 11); vì vậy kiểm tra chống leo thang coi họ đã có `chat.queue` tương ứng (§6), kể cả custom role chưa được cấp riêng quyền này.

Chủ dự án chốt **(b) kèm (c) làm nền**. Quy tắc áp khi Worker tìm hoặc tạo `customer` + `conversation` (brief §6 bước 4):

1. **Khách đã có người phụ trách** (sale phụ trách và/hoặc KTV, bác sỹ quen): hội thoại thuộc họ ngay. Một khách có **nhiều người phụ trách** (khách A: Sale 1 + KTV 1; khách B: Sale 1 + KTV 2); cả hai người thấy và trả lời. Mỗi người chỉ thấy khách của mình (`assigned`).
2. **Khách lạ** (chưa có hồ sơ hoặc chưa có người phụ trách): hội thoại vào **hàng chờ "chưa phân công" của cơ sở** có tài khoản Zalo nhận tin. Realtime và push gửi cho: Quản lý (`chat.assign` ở `branch`/`all`) và **các sale đang trực** (xem P-03). Sale nhắn trả lời đầu tiên thì thành người phụ trách (mục 2b; thao tác nguyên tử ở server). Không có nút "Nhận". Người được tự gán không cần `chat.assign`.
2b. **Bổ sung của chủ dự án (02/11, sau Q-20):** mọi sale có `chat.queue` ở cơ sở đều thấy khách lạ và tin mới. **Sale nhắn trả lời đầu tiên được hệ thống tự gán làm người phụ trách** (gán có điều kiện ở server: chỉ một người thắng nếu hai người gửi cùng lúc; người sau vẫn gửi được nhưng không thành người phụ trách). Quản lý (`chat.assign`) đổi người phụ trách bất kỳ lúc nào. Việc tự gán và đổi người làm ở S3; S2 chỉ lưu dữ liệu và hiện hàng chờ.
2c. **Ai được tự gán và nhận push khách lạ:** người có `chat.view` ở `branch`/`all` phủ cơ sở của hội thoại được coi như có `chat.queue` ở cơ sở đó: được tự gán khi nhắn trả lời đầu tiên (mục 2b) và nhận push loại `queue` (chủ dự án 02/11/2026; US-INB-09, US-PUSH-04). Chống leo thang: tự gán chỉ gán cho **chính người nhắn**, không bao giờ cho người khác.
2d. **Gửi tin vào hội thoại hàng chờ:** được phép với `chat.send` + `chat.queue` (hoặc `chat.view` `branch`/`all`) tại cơ sở của hội thoại. Đây là ngoại lệ có giới hạn của quy tắc "`chat.send` không rộng hơn `chat.view`" (§3 quy tắc 7) và **chỉ** áp cho hội thoại 1–1 chưa có người phụ trách `sale` (điều kiện hàng chờ, `erd.md` quyết định 11). Phạm vi kiểm khi request bắt đầu: request đã qua kiểm mà thua đua tự gán vẫn gửi được (mục 2b); request tới sau khi đã có người phụ trách `sale` mà người gửi chỉ có `assigned` + `chat.queue` (và không phải người phụ trách) nhận 404. Tin vẫn đi qua hàng đợi `send-<channel_account_id>` (bất biến 6). Ghi chú nội bộ không tự gán (mục 2g).
2e. **Loại người phụ trách khi tự gán:** luôn `sale` (hàng chờ định nghĩa theo `sale`), kể cả khi người gửi là Bác sỹ hoặc Chủ sở hữu; gán thêm KTV/bác sỹ theo mục 4, đổi người phụ trách qua `chat.assign`. **Cook tự chọn (08/11/2026), chờ chủ dự án xác nhận.**
2f. **Quản lý tin mẫu:** không thêm quyền mới. Tin mẫu toàn spa (`quick_replies.branch_id` null): người có `tenant.settings` (Chủ sở hữu). Tin mẫu của cơ sở: người có `chat.assign` phủ đúng cơ sở đó (Quản lý `branch`, Chủ sở hữu `all`). Mọi người có `chat.send` trong phạm vi hội thoại dùng được tin mẫu của tenant và của cơ sở hội thoại. Lý do: tránh thêm quyền khi chưa cần, không leo thang (`chat.assign` không cấp cho Sale/KTV/Bác sỹ trong template). **Cook tự chọn (08/11/2026), chờ chủ dự án xác nhận.**
2g. **Ghi chú nội bộ, @mention, thông báo:** tạo ghi chú cần `chat.send` trong phạm vi hội thoại (kể cả hội thoại hàng chờ theo mục 2d; không tự gán); xem ghi chú cần xem được hội thoại; xóa chỉ tác giả, trong 15 phút. Người được nhắc phải xem được hội thoại lúc lưu, nếu không 422 `MENTION_NOT_ALLOWED` và ghi chú không lưu (US-INB-12). Thông báo trong app, realtime và push tính người nhận bằng **cùng** hàm phạm vi (`apps/api/src/modules/chat/conversation-scope.ts`) ngay lúc gửi; mở một thông báo luôn kiểm lại quyền hiện tại (mất quyền → 404, không lộ nội dung).
2h. **Khách và da/sức khỏe (tham chiếu bảng §2, không đổi bảng):** hồ sơ khách theo `customer.view`/`customer.edit`/`customer.phone.full`; dữ liệu da/sức khỏe chỉ qua `customer.clinical.view` (xem) và `customer.clinical.note` (ghi, ghi nhận/rút đồng ý) trong phạm vi, **cộng** đồng ý `clinical_data` hiệu lực (Q-28 đã chốt 12/11/2026: (1a) + (3a); thiếu → 409 `CONSENT_REQUIRED`), mỗi lần xem ghi audit cùng transaction. Phạm vi da/sức khỏe = giao `customer.view` với `customer.clinical.view`/`.note`; id hồ sơ đã gộp → 404; cơ sở ghi nhận (đồng ý, ghi chú) phải được phạm vi `customer.clinical.note` của người ghi phủ; trạng thái đồng ý (`GET /customers/:id/consents`) xem bằng `customer.view` (S3-12, cook tự chọn 12/11/2026). Panel khách trong hộp chat không hiện dữ liệu da/sức khỏe. Danh mục nhãn và định nghĩa trường tuỳ biến: đọc `customer.view`, ghi `tenant.settings`; gắn/gỡ nhãn `customer.edit` trong phạm vi (S3-10c, cook tự chọn 10/11/2026). Định danh SĐT và gộp: `customer.edit` phủ hồ sơ (gộp: phủ cả hai, chỉ cặp có ghi nhận SĐT trùng, tập cơ sở > 1 cần phủ mọi cơ sở; S3-11, cook tự chọn 10/11/2026). Mỗi route S3 (chat, khách, da/sức khỏe, push, thông báo) có đủ 4 ca test §8, kèm ca realtime/push. Timeline khách (S3-13, cook tự chọn 11/11/2026): route cần `customer.view` phủ khách; mục hội thoại theo ngày và ghi chú nội bộ lọc theo `chat.view`/hàng chờ của từng hội thoại; ghi chú khách, người phụ trách, đổi nhãn/hạng/giai đoạn, gộp, đồng ý theo `customer.view`; mục da/sức khỏe chỉ tiêu đề cho người có `customer.clinical.view` phủ khách, không nội dung, không log xem; SĐT trong mục luôn che. Mục trả hàng (`order_return`, từ `customer_order_returns`) và quy đổi buổi (`package_conversion`, từ `customer_package_usages`) theo `customer.view`; `package_conversion` còn cần gói cước có `customer_app`, thiếu thì chỉ nguồn này rỗng, không 403 (S33-06d).
2i. **Nhắn Zalo từ hồ sơ khách (S34-01; W1–W2, 25/12/2026):** liệt kê tài khoản và mở hội thoại 1–1 cần `customer.view` phủ khách **và** `chat.send`; thiếu một trong hai → 403. Mở được đúng ở nơi gửi được (mục 2d): `chat.send` `all`/`branch` phủ một cơ sở của tài khoản; hoặc là người phụ trách khách (`assigned`; để tạo hội thoại mới còn phải có role toàn chuỗi hoặc ở một cơ sở của tài khoản); hoặc có hàng chờ phủ tài khoản và khách chưa có `sale`. Còn lại, khách đã gộp, tài khoản hệ thống Zalo hoặc tenant khác → 404. Người mở thành `sale` theo đúng điều kiện mục 2b, 2c, 2e (không chiếm của người khác, có audit). Mở hội thoại không gửi tin. Hội thoại mới lấy cơ sở tạo của tài khoản (ADR 0003 M3). Chưa biết Zalo của khách trên tài khoản đó → 409 `ZALO_IDENTITY_UNKNOWN`; tài khoản cần quét lại QR → 409 `CHANNEL_ACCOUNT_DISCONNECTED` khi tạo mới; tài khoản đã gỡ → 409 `CHANNEL_ACCOUNT_REMOVED`. Không trả và không nhận `uid`.
2j. **Tra SĐT trên Zalo (S34-02; 25/12/2026):** `POST /customers/zalo-lookups` tra một SĐT trên một tài khoản Zalo để nhân viên xem đúng người trước khi mở hội thoại. Quyền: `customer.view` **và** `chat.send` **và** đọc được chat (`chat.view` hoặc `chat.queue`). Tra SĐT của khách có sẵn cần `customer.view` phủ khách; tra SĐT gõ tay cần thêm `customer.edit` và `customer.view` `all`/`assigned` (như tạo khách). Tài khoản phải là nơi gửi được cho khách đó (mục 2i); với SĐT gõ tay, người tra được coi là người phụ trách tương lai (phạm vi `assigned`: có role toàn chuỗi hoặc ở một cơ sở của tài khoản). Mọi kiểm tra chạy **trước khi** tốn lượt tra (30/giờ/tài khoản), theo thứ tự: quyền → 403; khách hoặc tài khoản ngoài phạm vi, đã gộp, tenant khác → 404 cùng thân, SĐT gõ sai → 400; thiếu quyền đọc chat → 403; khách đã có hội thoại hoặc Zalo trên tài khoản → trả `known`, không tra; tài khoản cần quét lại QR → 409 `CHANNEL_ACCOUNT_DISCONNECTED`, đã gỡ → 409 `CHANNEL_ACCOUNT_REMOVED`; khách không có SĐT → 409 `CUSTOMER_PHONE_MISSING`; SĐT gõ tay đã thuộc một khách → 409 `PHONE_EXISTS`, không kèm id, cùng thân dù khách đó trong hay ngoài phạm vi. Có kết quả thì kiểm lại toàn bộ; mất quyền trong lúc chờ → 403/404, không trả người tìm thấy. Mỗi lượt tra, kể cả lượt dùng lại kết quả "không thấy" trong 10 phút, ghi audit `customer.zalo_lookup` (chỉ id và mã kết quả). Tài khoản hệ thống Zalo và chính tài khoản của spa trả `not_found`. Kết quả chỉ có trạng thái, mã ngắn hạn, tên (che SĐT) và ảnh; **không bao giờ** trả `uid`, `globalId` hay SĐT. Tra không tạo khách, không tạo hội thoại, không gửi tin. `GET /customers/zalo-lookups/accounts` (S34-03a, chỉ đọc, không tốn lượt tra) cần đúng các quyền của tra SĐT gõ tay và chỉ liệt kê tài khoản `zalo_personal` đang `active` gửi được cho khách sắp tạo (`chat.send` `all`/`branch`, hoặc `assigned` + làm ở cơ sở của tài khoản); không tính hàng chờ.
    **Xác nhận (S34-02c):** `POST /customers/zalo-lookups/confirm` đổi mã tra thành hội thoại trong một transaction, không gửi tin. Mã gắn với đúng người tra, tenant, tài khoản Zalo và khách (hoặc SĐT gõ tay), dùng được 10 phút; client chỉ gửi mã và tên khách mới, không gửi `customerId` hay `uid`. Mọi quyền và phạm vi ở trên được **kiểm lại** lúc xác nhận: SĐT của khách có sẵn cần `customer.view` phủ khách; SĐT gõ tay cần thêm `customer.edit` và `customer.view` `all`/`assigned`. SĐT chưa thuộc ai thì tạo khách nguồn `manual`, người xác nhận **luôn** thành `sale` (kể cả `customer.view` `all`, W2; có audit). Nếu SĐT hoặc người Zalo đó đã là một khách thì dùng khách ấy, chỉ khi người xác nhận sửa được khách; người lạ do đồng bộ danh bạ tạo, chưa có dữ liệu, thì gộp vào khách (M18). Xác nhận lại cùng mã, hoặc hai người xác nhận cùng SĐT cùng lúc, vẫn ra một khách và một hội thoại. Mỗi lần xác nhận thành công hoặc xung đột ghi audit `customer.zalo_link` (chỉ id và mã kết quả). Mã lỗi:

    | Trường hợp | Trả về |
    | --- | --- |
    | Thiếu `customer.view`, `chat.send`, quyền đọc chat; SĐT gõ tay mà thiếu `customer.edit` | 403 `PERMISSION_DENIED` |
    | Mã sai, của người khác hoặc tenant khác; khách hoặc tài khoản nay ngoài phạm vi | 404 cùng thân |
    | Mã của mình đã quá 10 phút; SĐT không còn thuộc khách đã tra | 409 `ZALO_LOOKUP_EXPIRED` |
    | SĐT gõ tay hoặc người Zalo đó đã thuộc khách mà người xác nhận không sửa được | 409 `PHONE_EXISTS`, không kèm id |
    | Người Zalo đó thuộc khách khác, hoặc khách đã có Zalo khác | 409 `ZALO_IDENTITY_CONFLICT`; không gộp, không mở hội thoại; hai hồ sơ khác nhau thì ghi xung đột để xử lý tay |
    | Tài khoản cần quét lại QR / đã gỡ | 409 `CHANNEL_ACCOUNT_DISCONNECTED` / `CHANNEL_ACCOUNT_REMOVED`; khách vừa tạo bị hoàn tác |

3. **Quá X phút chưa ai nhận** (X là ngưỡng SLA mặc định, Q-06): cảnh báo Quản lý cơ sở. Quản lý gán thủ công bất kỳ lúc nào (`chat.assign`).
4. **KTV/bác sỹ** do sale hoặc Quản lý gán sau theo dịch vụ; không nằm trong luồng tự gán của khách lạ.
5. **Khách trả lời campaign** vào hộp chat của người phụ trách (brief §9); nếu chưa có thì áp mục 2.
6. Mọi lần gán, nhận, chuyển ghi audit log (đã có trong danh mục).

Chống leo thang giữ nguyên: tự gán chỉ gán cho **chính người nhắn trả lời đầu tiên**; không gán thay người khác nếu thiếu `chat.assign`. **Không có nút "Nhận"** (chủ dự án bỏ 02/11); mục 2 ở trên chỉ còn là hàng chờ hiển thị, người gán là mục 2b.

Mục 2b do chủ dự án bổ sung 02/11; 08/11/2026 S3-01 làm rõ 2c–2h.

### 7.2 Lịch hẹn (S4)

Nguồn: brief §8, §9; `BKG-booking.md`; `erd.md` mục 14; quyết định Q-37, Q-39, Q-40, Q-43. Quyền `appointment.view|create|approve` đã có trong bảng §2/§3; PR này **không sửa** bảng §2/§3.

**1. Điều kiện phạm vi `appointment.view`.** Một hàm dùng chung cho API danh sách/chi tiết, bộ đếm "chờ duyệt" trên menu, realtime và push (S4-07a tạo `apps/api/src/modules/booking/appointment-scope.ts`, cùng kiểu `conversation-scope.ts`). Bí danh bảng `a` = `appointments`:

| Phạm vi | Điều kiện thêm vào truy vấn (ngoài RLS) |
| --- | --- |
| `all` | không thêm (chỉ RLS theo `tenant_id`) |
| `branch` | `a.branch_id = ANY(:branchIds)` |
| `assigned` | `EXISTS (SELECT 1 FROM customer_assignees ca WHERE ca.tenant_id = a.tenant_id AND ca.customer_id = a.customer_id AND ca.user_id = :me)` (cùng dạng `erd.md` mục 11) |
| `own` | `a.performer_user_id = :me` |

Ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi; thiếu quyền chức năng → 403 (§5). Lịch của khách đã gộp xử lý theo `customers.merged_into_id` như mục 2h.

**2. Tạo lịch (`appointment.create`).** Ở phạm vi S, người tạo phải thấy khách qua `customer.view` và `appointment.create` phải phủ **cơ sở của lịch** (S15-06, ADR 0003 M7): `all`, hoặc `branch` chứa cơ sở của lịch, tới mọi khách người tạo thấy qua `customer.view` (kể cả khách chưa có lịch sử tại cơ sở đó); `assigned` chỉ tới khách được gán cho người tạo; không phủ cơ sở của lịch → 404. Không xét thành viên cơ sở (M6) của khách khi tạo lịch. Trước S15-06 (cook chọn 14/11/2026) `branch` xét theo cơ sở chính của khách; lý do giữ nguyên: không rộng hơn `customer.view`, giống quy tắc `chat.send` (§3 quy tắc 7). Tạo thẳng `confirmed` khi người tạo có `appointment.approve` phủ cơ sở (Q-39 (b)): bắt buộc người làm có kỹ năng, tài nguyên khi dịch vụ cần, kiểm khả dụng; lịch sử ghi hai bước (`pending` rồi `confirmed`). Người khác tạo `pending`; gửi `confirmed` mà thiếu `appointment.approve` → 403. Lịch tại quầy (`walk_in`, S30-01) cần thêm `appointment.approve` phủ cơ sở (thiếu → 403), và `customer.package` khi chọn dòng gói để trừ (thiếu → 403; dòng gói ngoài phạm vi hoặc của khách khác → 404). API (S30-02): `POST /customers/:id/walk-in` (`appointment.create`, header `Idempotency-Key` bắt buộc), body `branchId`, `serviceId`, `finish` (`start` | `complete`), tùy chọn `performerUserId`, `resourceId`, `customerPackageItemId`, `internalNote`, `overrideOverlap` + `overrideReasonCode` (đi cùng nhau); khách lấy từ đường dẫn, body có `customerId` → 422; giờ bắt đầu do server lấy. Trùng lịch theo `overlapPolicy` (Q-105 (a), mặc định, chưa xác nhận bởi chủ dự án). `GET /appointments/availability?includeNow=true` (S30-03a) trả thêm `now` (ai rảnh, id phòng rảnh ở phút hiện tại), cùng quyền và phạm vi như cũ; tên phòng vẫn cần `booking.settings`.

**3. Quyền cấu hình (Q-40 (1a)).** Quyền mới `booking.settings`, phạm vi `branch` hoặc `all` (Chủ sở hữu `all`, Quản lý `branch`); không phải `ownerOnly`; chống leo thang theo §6. Danh mục dịch vụ toàn spa, mẫu tin tự động, cờ `booking.publicEnabled` cần phạm vi `all`; phòng/giường, giờ mở cửa, ngày đóng, kỹ năng nhân viên, bật dịch vụ của cơ sở cần phủ đúng cơ sở. Bảng §2/§3 và `SYSTEM_ROLE_TEMPLATES` đã thêm `booking.settings` ở S4-05a (migration 0058).

**4. Chuyển trạng thái (Q-40 (2a)).** Chỉ các cạnh của bảng brief §8 (Q-37 (a)); cạnh khác → 409 `INVALID_TRANSITION` kèm trạng thái hiện tại.

| Cạnh | Quyền cần có |
| --- | --- |
| Chờ duyệt → Đã xác nhận; Chờ duyệt → Đề xuất giờ khác; Chờ duyệt → Từ chối | `appointment.approve` phủ cơ sở |
| Đề xuất giờ khác → Đã xác nhận (nhân viên) | `appointment.approve` phủ cơ sở |
| Đề xuất giờ khác → Đã xác nhận (khách bấm link) | token link `proposal` hợp lệ; server kiểm lại khả dụng |
| Sửa/dời lịch `confirmed` (US-BKG-17) | `appointment.approve` phủ cơ sở, khóa `version` |
| Đã xác nhận → Đã check-in | `appointment.approve` phủ cơ sở **hoặc** `appointment.create` phủ lịch **hoặc** người làm được gán (có `appointment.view` và `performer_user_id = tôi`) |
| Đã xác nhận → Vắng mặt; Đã xác nhận → Đã hủy; Đã check-in → Đã hủy; Đang làm → Đã hủy | `appointment.approve` phủ cơ sở **hoặc** `appointment.create` phủ lịch |
| Đã check-in → Đang làm; Đang làm → Hoàn thành | người làm được gán **hoặc** `appointment.approve` phủ cơ sở |
| Đề xuất giờ khác → Đã hủy, nhân viên (US-BKG-10) | `appointment.approve` phủ cơ sở |
| Đề xuất giờ khác → Đã hủy, hệ thống (quá giờ hẹn đề xuất) | actor `system`, lý do `proposal_expired` |

Hủy cần lý do; `no_show` chỉ sau giờ bắt đầu (US-BKG-14). Hủy có tùy chọn `notifyCustomer: false` (nút "Xóa lịch hẹn", cùng quyền hủy): vẫn ghi trạng thái `cancelled`, lịch sử và audit nhưng không tạo thông báo/push cho khách. Bảng `transitions` của demo rộng hơn brief (có thêm cạnh hủy/từ chối); theo brief (Q-37 (a)).

**Bổ sung của chủ dự án (19/12/2026):** người làm được gán được tự check-in lịch của mình (không cần `appointment.create`/`appointment.approve`), nối tiếp luồng đang làm → hoàn thành đã cho phép từ Q-40 (2a).

**5. Gửi link đặt lịch (US-BKG-05).** Theo story: cần `appointment.create` phủ khách **và** `chat.send` trong phạm vi hội thoại; hội thoại phải 1–1 có khách (nhóm Zalo → 422 `BOOKING_LINK_NOT_ALLOWED`); trang công khai tắt → 409 `BOOKING_DISABLED`. Tạo link và gửi tin là hai bước: tạo link cần cả hai quyền trên, tin đi qua `POST /api/conversations/:id/messages` thường. Thu hồi link (`booking_link.revoked`): người tạo hoặc người có `appointment.approve` phủ cơ sở của link (cook chọn, vì story không nói; phương án loại: chỉ Chủ sở hữu, quá hẹp cho Quản lý cơ sở).

**6. Ai nhận thông báo, realtime, push.** Người nhận tính bằng cùng hàm phạm vi mục 1 ngay lúc gửi; mở thông báo luôn kiểm lại quyền hiện tại (mất quyền → 404). Người vừa mất quyền không nhận.

| Kind | Người nhận |
| --- | --- |
| `appointment_pending` | người có `appointment.approve` phủ cơ sở của lịch |
| `appointment_assigned` | người làm được gán (khi `confirmed` hoặc đổi người) |
| `appointment_pending_overdue` | cùng nhóm duyệt; ngưỡng `inbox.slaMinutes` (null = tắt); một lần mỗi lịch; lịch đã qua giờ bắt đầu thì ngừng báo, không tự đổi trạng thái (Q-43 (1); Q-06 còn `Mở`, không tự trả lời) |
| `appointment_proposal_failed` | cùng nhóm duyệt, khi khách xác nhận đề xuất mà hết chỗ |

Payload chỉ có `kind` + id; chế độ riêng tư của tenant bật → chữ chung (bất biến 7). Realtime cập nhật danh sách lịch và số chờ duyệt chỉ cho người có quyền xem lịch đó.

**7. Test.** Mỗi route lịch hẹn, realtime và push có đủ bốn ca của §8.

### 7.3 Mã S4

**Audit** (cùng transaction với thao tác gốc; chỉ id và mã trường, không tên khách, SĐT, ghi chú, lý do tự do, token):

| Mã | Khi nào |
| --- | --- |
| `service.changed` | tạo/sửa/ẩn dịch vụ, bật dịch vụ ở cơ sở |
| `resource.changed` | tạo/sửa/tắt phòng, giường, máy |
| `branch.booking_settings_changed` | đổi giờ mở cửa, ngày đóng, đặt trước tối thiểu/tối đa của cơ sở |
| `staff_skill.changed` | đổi kỹ năng/cờ bác sỹ của nhân viên theo cơ sở |
| `booking_link.created` | tạo link (id link, khách, cơ sở) |
| `booking_link.revoked` | thu hồi link |
| `appointment.created` | tạo lịch (nguồn `staff` hoặc `booking_link`) |
| `appointment.walk_in_created` | tạo lịch tại quầy (`finish`, id dòng gói đã chọn nếu có) |
| `appointment.updated` | sửa/dời lịch (mã trường đổi) |
| `appointment.overlap_override` | nhân viên đặt trùng lịch (mã lý do, id lịch bị chồng) |
| `appointment.acknowledged` | người làm bấm "Đã nhận" lịch (chỉ id) |
| `appointment.status_changed` | mọi chuyển trạng thái |
| `branch.booking_defaults_applied` | tạo cơ sở mới chép cả bộ mặc định (khung đặt lịch, dịch vụ mẫu, mẫu ca, lịch tuần, kho mặc định `Kho chính`; S16-11b, S27-03; chỉ id cơ sở) |
| `billing.voucher_catalog_changed` | tạo/sửa/lưu trữ/khôi phục voucher (S32-04; id voucher, hành động và mã trường đổi, không tên, mệnh giá, giá bán) |

**Outbox** (payload chỉ id): `appointment.pending`, `appointment.proposed`, `appointment.confirmed`, `appointment.rejected`, `appointment.checked_in`, `appointment.in_progress`, `appointment.completed` (thêm id khách, dịch vụ, cơ sở), `appointment.cancelled`, `appointment.no_show`, `appointment.updated` (phát khi sửa/dời/đổi người/phòng/ghi chú có trường đổi).

**Realtime:** `appointment.changed` (id + trạng thái) cho người xem được lịch; `appointments.pending_changed` (rỗng) cho người xem + duyệt được lịch.

**Kind thông báo/push:** `appointment_pending`, `appointment_pending_overdue`, `appointment_assigned`, `appointment_proposal_failed` (người nhận: mục 7.2.6).

**Mã lỗi:**

| Mã | HTTP | Câu hiển thị |
| --- | --- | --- |
| `SLOT_TAKEN` | 409 | "Giờ này vừa có người đặt, chọn giờ khác." |
| `OUTSIDE_OPENING_HOURS` | 409 | "Cơ sở không mở cửa đủ thời gian cho dịch vụ này." |
| `HOLD_EXPIRED` | 409 (story US-BKG-07) | "Đã hết thời gian giữ chỗ. Quay lại để chọn giờ." |
| `BOOKING_ALREADY_OPEN` | 409 | "Spa đã nhận yêu cầu của bạn." |
| `INVALID_TRANSITION` | 409 | "Không thể chuyển lịch hẹn sang trạng thái này." |
| `PERFORMER_NOT_QUALIFIED` | 422 (cook chọn; story không nêu HTTP) | "Người làm chưa có kỹ năng cho dịch vụ này." |
| `RESOURCE_IN_USE` | 409 (cook chọn) | "Phòng/giường đã có lịch ở khung giờ này." |
| `BOOKING_LINK_NOT_ALLOWED` | 422 (story US-BKG-05; prompt ghi 403, theo story) | "Chỉ gửi link đặt lịch trong hội thoại 1-1 với khách." |
| `BOOKING_DISABLED` | 409 khi tạo link (story US-BKG-05); trang công khai: 403 cùng thân chung (cook chọn) | "Spa tạm ngừng đặt lịch trực tuyến, vui lòng nhắn Zalo." |

`VERSION_CONFLICT` 409 dùng mã chung đã có.

### 7.4 Ca làm và nghỉ (S5)

Nguồn: `SHF-shifts.md`, `BKG-booking.md` US-BKG-19…21, `erd.md` mục 15; Q-45 (a), Q-46 (a), Q-47 (1a)(2a)(3a), Q-48 (a). Quyền `shift.*` và `report.view` đã có trong bảng §2/§3; **không sửa bảng quyền hoặc role template** trong S5-01b. Thiếu quyền chức năng → 403; bản ghi ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi. `all` luôn vẫn chịu RLS theo `tenant_id`.

**1. Điều kiện phạm vi SQL.** Cùng quy tắc cho truy vấn API, danh sách, chi tiết, bộ đếm, realtime và push. `s` là bí danh của `shifts`; `t` là `time_off_requests`; `r` là `shift_swap_requests`. Lịch sử yêu cầu nghỉ lọc qua hàng cha `t`. `:branchIds` là các cơ sở hiệu lực của người dùng, `:me` là id người dùng hiện tại.

| Quyền / phạm vi | `shifts s` | `time_off_requests t` | `shift_swap_requests r` |
| --- | --- | --- | --- |
| `shift.view` `all` | không thêm điều kiện (RLS) | không thêm điều kiện (RLS) | không thêm điều kiện (RLS) |
| `shift.view` `branch` | `s.branch_id = ANY(:branchIds)` | `t.branch_id = ANY(:branchIds)` | `r.branch_id = ANY(:branchIds)` |
| `shift.view` `own` | `s.user_id = :me` | `t.user_id = :me` | `r.user_id = :me` |
| `shift.manage` `all` (ghi) | không thêm điều kiện (RLS) | không thêm điều kiện (RLS) | không thêm điều kiện (RLS) |
| `shift.manage` `branch` (ghi) | `s.branch_id = ANY(:branchIds)` | `t.branch_id = ANY(:branchIds)` | `r.branch_id = ANY(:branchIds)` |
| `shift.register` `own` (tạo yêu cầu) | — | chỉ tạo với `t.user_id = :me` | chỉ tạo với `r.user_id = :me` |

`shift.manage` chỉ nhận `branch`/`all`; `shift.register` chỉ nhận `own`. `shift.register` chỉ tạo yêu cầu nghỉ/đổi ca cho chính mình; yêu cầu tạo cho người khác → 404 `NOT_FOUND`. Người xin chỉ tự hủy yêu cầu nghỉ của mình khi còn `pending` (`t.user_id = :me`); không được tự quyết định yêu cầu. Người dùng chỉ có `shift.view` không được ghi. `shift.manage` được dùng để xếp/sửa ca và duyệt yêu cầu trong phạm vi; không làm rộng quyền của người dùng ngoài phạm vi tương ứng.

`report.view` áp cùng cách lọc lên cả tổng hợp lịch và ca:

| Phạm vi | Lịch `appointments a` | Ca `shifts s` |
| --- | --- | --- |
| `all` | không thêm điều kiện (RLS) | không thêm điều kiện (RLS) |
| `branch` | `a.branch_id = ANY(:branchIds)` | `s.branch_id = ANY(:branchIds)` |
| `own` | `a.performer_user_id = :me` | `s.user_id = :me` |

**2. Hàm phạm vi dùng chung.** S5-05a tạo `apps/api/src/modules/shift/shift-scope.ts`, theo mẫu `apps/api/src/modules/booking/appointment-scope.ts`. Tất cả API, bộ đếm, sự kiện realtime và push gọi cùng hàm; không lọc phạm vi chỉ ở giao diện. Người mở thông báo được kiểm tra lại quyền hiện tại, mất quyền → 404.

**3. Nghỉ và đổi ca.** Người có `shift.manage` phủ cơ sở được tạo nghỉ trực tiếp cho người khác ở trạng thái `approved`; audit `time_off.created_by_manager`. Người duyệt/từ chối nghỉ hoặc đổi ca phải có `shift.manage` phủ cơ sở của yêu cầu. Người xin không tự duyệt yêu cầu của chính mình, kể cả khi có `shift.manage`: trả 403 `PERMISSION_DENIED` (mã chung). Đây là lựa chọn chốt cho S5-01b.

**4. Chống leo thang.** Áp dụng nguyên tắc §6: người tạo/sửa/gán quyền không cấp quyền hay phạm vi lớn hơn quyền hiệu lực của mình. Không thêm quyền ngoài `shift.*` và `report.view`; bảng §2/§3 và template role giữ nguyên. Tạo yêu cầu nghỉ/đổi ca của bản thân không trao quyền quản lý; thao tác quản lý luôn cần `shift.manage` phủ đúng cơ sở.

**5. Người nhận thông báo, push và nhắc lịch.** Xác định người nhận tại lúc gửi, dùng cùng hàm phạm vi; không nhận ngoài phạm vi. Payload chỉ có loại và id; chế độ riêng tư bật thì dùng chữ chung. Mở thông báo kiểm lại quyền; mất quyền → 404.

| Kind | Người nhận |
| --- | --- |
| `time_off_requested` | Người có `shift.manage` phủ cơ sở của yêu cầu nghỉ, trừ người xin (`requested_by`) |
| `time_off_decided` | Người xin nghỉ |
| `shift_changed` | Người có ca bị đổi; gộp một tin cho mỗi người nếu sửa nhiều ca |
| `appointments_affected` | Người có `appointment.approve` phủ cơ sở của lịch bị ảnh hưởng |

Nhắc lịch `reminder_24h`/`reminder_2h` là tin Zalo cho khách, không phải push. Gửi trong 07:00–21:00 `Asia/Ho_Chi_Minh`, tôn trọng `opt_outs`, bỏ nhắc 24h khi mốc đã qua và chỉ gửi nhắc 2h nếu còn ít nhất 30 phút. Tin qua hàng đợi `send-<channel_account_id>`, ưu tiên “tin tự động giao dịch” (dưới chat tay, trên campaign); chỉ gửi khi khách có hội thoại trên tài khoản của cơ sở.

**6. Realtime và kiểm thử.** `shift.changed` mang id và chỉ tới người có `shift.view` phủ ca đó: scope `branch` nhận ca thuộc cơ sở được cấp, scope `own` chỉ nhận ca của chính mình. `time_off.changed` chỉ tới người xem được yêu cầu. Số “Cần xử lý” dùng `appointments.pending_changed` hiện có và đúng phạm vi `appointment.approve`. Mỗi route ca, nghỉ, đổi ca, báo cáo, Tổng quan, bộ đếm, realtime và push phải có đủ bốn ca §8: quyền đúng trong phạm vi → OK; thiếu quyền → 403; ngoài phạm vi → 404; tenant khác → không thấy. Kiểm tra cả trường hợp người vừa mất quyền không nhận realtime/push và mở thông báo bị 404.

### 7.5 Mã S5

**Audit** (cùng transaction với thao tác gốc; chỉ id + mã trường, không tên, lý do, SĐT hay nội dung tin):

| Mã | Khi nào |
| --- | --- |
| `shift_template.changed` | Tạo/sửa/lưu trữ mẫu ca |
| `shift.changed` | Xếp, sửa, xóa ca hoặc áp dụng đổi ca |
| `time_off.requested` | Nhân viên xin nghỉ |
| `time_off.decided` | Duyệt/từ chối nghỉ |
| `time_off.created_by_manager` | Quản lý tạo nghỉ cho người khác, trạng thái `approved` |
| `shift_swap.requested` | Nhân viên xin đổi ca của mình |
| `shift_swap.decided` | Duyệt/từ chối đổi ca |
| `appointment.acknowledged` | Người làm xác nhận đã nhận lịch |
| `appointment_reminder.sent` | Nhắc lịch đã gửi |
| `appointment_reminder.skipped` | Nhắc lịch được bỏ qua |
| `appointment_reminder.failed` | Gửi nhắc lịch thất bại |

**Outbox** (payload chỉ id): `shift.changed`, `time_off.decided`.

**Kind thông báo/push:** `time_off_requested`, `time_off_decided`, `shift_changed`, `appointments_affected` (người nhận theo §7.4.5).

**Realtime:** `shift.changed` (id) chỉ tới người có `shift.view` phủ ca đó: scope `branch` nhận ca thuộc cơ sở được cấp, scope `own` chỉ nhận ca của chính mình. `time_off.changed` chỉ tới người xem được yêu cầu; số “Cần xử lý” qua `appointments.pending_changed` hiện có.

**Mã lỗi:**

| Mã | HTTP | Câu hiển thị |
| --- | --- | --- |
| `SHIFT_OVERLAP` | 409 | “Ca làm bị trùng giờ với ca khác.” |
| `TIME_OFF_OVERLAP` | 409 | “Khoảng nghỉ bị trùng với yêu cầu nghỉ khác.” |
| `PERFORMER_OFF_SHIFT` | 409 | “Người làm không có ca trong khung giờ này.” Quản lý có `appointment.approve` vẫn có thể đề xuất giờ khác. |
| `VERSION_CONFLICT` | 409 | Mã chung đã có: “Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.” |
| `INVALID_TRANSITION` | 409 | Mã chung đã có (§7.2): “Không thể chuyển lịch hẹn sang trạng thái này.” |

### 7.6 Campaign, segment, opt-out (S6)

Nguồn: `CMP-campaign.md` US-CMP-01…16, `erd.md` mục 16 (`opt_outs`, `opt_out_events`, `segments`, `campaigns`, `campaign_status_history`, `campaign_recipients`); luồng duyệt theo đề xuất (a) của Q-52, bật campaign theo gói theo đề xuất (a) của Q-57 (hai câu hỏi còn mở, chủ dự án chốt ở S6-08 / S6-03). Quyền `campaign.create`, `campaign.approve`, `customer.*`, `chat.view`, `tenant.settings` đã có trong bảng §2/§3; **không sửa bảng quyền hoặc role template** trong S6-01b. Thiếu quyền chức năng → 403; bản ghi ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi. `all` luôn vẫn chịu RLS theo `tenant_id`.

**1. Điều kiện phạm vi SQL.** Cùng quy tắc cho truy vấn API, danh sách, chi tiết, bộ đếm, realtime và push. `c` là bí danh của `campaigns`; `s` là `segments`. `campaign_recipients` và `campaign_status_history` lọc qua campaign cha `c`. `:branchIds` là các cơ sở hiệu lực của người dùng.

| Quyền / phạm vi | `campaigns c` | `segments s` |
| --- | --- | --- |
| `campaign.create` / `campaign.approve` `all` | không thêm điều kiện (RLS) | không thêm điều kiện (RLS), gồm segment toàn spa (`s.branch_id is null`) |
| `campaign.create` / `campaign.approve` `branch` | `c.branch_id = ANY(:branchIds)` | `s.branch_id = ANY(:branchIds)` (segment toàn spa không thấy) |

`campaign.create` và `campaign.approve` chỉ nhận `branch`/`all`. Segment toàn spa (`branch_id` null) chỉ người có phạm vi `all` xem, dùng và sửa; người phạm vi `branch` gọi tới → 404 `NOT_FOUND`.

**2. Hàm phạm vi dùng chung.** `apps/api/src/modules/campaign/campaign-scope.ts`, theo mẫu `apps/api/src/modules/booking/appointment-scope.ts` và `apps/api/src/modules/shift/shift-scope.ts`. Tất cả API, bộ đếm, sự kiện realtime và push gọi cùng hàm; không lọc phạm vi chỉ ở giao diện.

**3. Hành động.** "Phủ" = quyền có phạm vi phủ `campaigns.branch_id` (với segment: phủ `segments.branch_id`; segment toàn spa cần `all`).

| Hành động | Điều kiện |
| --- | --- |
| Xem campaign (danh sách, chi tiết, lịch sử) | `campaign.create` hoặc `campaign.approve` phủ |
| Tạo, sửa (chỉ khi `draft`, `rejected`, `paused`, `auto_paused`) | `campaign.create` phủ. Sửa khi `paused`/`auto_paused` luôn đưa campaign về `pending_approval`, không ngoại lệ theo người sửa |
| Gửi duyệt | `campaign.create` phủ |
| Lên lịch thẳng (không qua `pending_approval`) | `campaign.approve` `all`; hoặc cài đặt "Campaign cần duyệt" tắt và `campaign.approve` phủ |
| Duyệt / từ chối | Duyệt bật: `campaign.approve` `all` và khác `created_by` (cùng người → 403 `CAMPAIGN_SELF_APPROVAL`). Duyệt tắt: `campaign.approve` phủ, khác người tạo. Từ chối bắt buộc lý do (cột riêng của campaign, không vào log hay audit) |
| Tạm dừng | `campaign.create` hoặc `campaign.approve` phủ |
| Tiếp tục sau tạm dừng tay (`paused`) | Người đã tạm dừng (`paused_by`) hoặc `campaign.approve` phủ |
| Tiếp tục sau tự tạm dừng (`auto_paused`) | Chỉ `campaign.approve` phủ |
| Tiếp tục khi campaign đã sửa sau duyệt | 409 `INVALID_TRANSITION` (campaign đã về `pending_approval`, phải duyệt lại) |
| Hủy | `campaign.create` hoặc `campaign.approve` phủ |
| Segment: tạo, sửa, lưu trữ | `campaign.create` phủ cơ sở của segment (segment toàn spa: `all`) |
| Segment: xem trước | Số đếm tính theo phạm vi của người gọi; danh sách mẫu ≤ 20 khách chỉ gồm khách mà người gọi có `customer.view` phủ, SĐT luôn che |
| Người nhận của campaign | Xem được campaign. Tên khách chỉ khi có `customer.view` phủ khách, không thì "Khách #<4 ký tự đầu id>"; nút mở hội thoại khi có `chat.view` phủ hội thoại |
| Ghi opt-out / nhận lại | `customer.edit` phủ khách (403/404 như §5) |
| Thấy nhãn "Không nhận campaign" | Ai xem được hồ sơ khách (`customer.view`) hoặc hội thoại (`chat.view`). Opt-out không phụ thuộc gói |
| Cài đặt → Campaign | `tenant.settings`; audit `tenant.settings_changed` |

Gói của tenant không có tính năng `campaign` (theo đề xuất (a) của Q-57): mọi API campaign và segment trả 403 `CAMPAIGN_DISABLED`, kiểm **sau** quyền chức năng và **trước** phạm vi; menu ẩn. API opt-out vẫn chạy.

**4. Chống leo thang.** Theo §6. Không thêm quyền ngoài danh mục hiện có; tạo campaign không trao quyền duyệt, có `campaign.approve` không cho tự duyệt campaign của mình.

**5. Người nhận thông báo và push.** Xác định người nhận tại lúc gửi bằng hàm phạm vi mục 2; mở thông báo kiểm lại quyền hiện tại, mất quyền → 404. Payload chỉ id + mã; chế độ riêng tư bật thì không hiện tên campaign.

| Kind | Người nhận |
| --- | --- |
| `campaign_pending_approval` | Người duyệt được campaign theo mục 3, trừ người tạo |
| `campaign_decided` | Người tạo (`created_by`) |
| `campaign_auto_paused` | Người có `campaign.create` hoặc `campaign.approve` phủ cơ sở của campaign |

**6. Realtime.** `campaign.changed` chỉ mang `campaignId`, tới người xem được campaign (mục 3); gộp tối đa 1 sự kiện mỗi 2 giây cho mỗi campaign; client tải lại qua API. Tin khách trả lời campaign đi theo luồng hội thoại thường và quy tắc §7.1.

**7. Kiểm thử.** Mỗi endpoint mới (campaign, segment, người nhận, opt-out, cài đặt) có đủ bốn ca §8. Test âm bắt buộc: Quản lý phạm vi `branch` sửa campaign `paused` rồi bấm "Tiếp tục" → 409 `INVALID_TRANSITION`; người tạo tự duyệt → 403 `CAMPAIGN_SELF_APPROVAL`; người phạm vi `branch` gọi segment toàn spa → 404 `NOT_FOUND`. Kiểm cả người vừa mất quyền không nhận realtime/push và mở thông báo bị 404.

### 7.7 Mã S6

**Audit** (cùng transaction với thao tác gốc; chỉ id + mã, không tên campaign, nội dung tin, lý do tự do, tên hay SĐT khách):

| Mã | Khi nào | Trường |
| --- | --- | --- |
| `segment.changed` (mới) | Tạo, sửa, lưu trữ segment | `action`, mã các trường lọc đã đổi |
| `campaign.created` (dùng lại) | Tạo campaign | id |
| `campaign.config_changed` (dùng lại) | Sửa campaign | mã trường đã đổi; nội dung tin chỉ ghi "đã thay đổi" |
| `campaign.submitted` (mới) | Gửi duyệt (kể cả sửa campaign tạm dừng, quay lại chờ duyệt) | id |
| `campaign.approved` (dùng lại) | Duyệt, kể cả lên lịch thẳng | id |
| `campaign.rejected` (mới) | Từ chối | id (lý do nằm ở cột riêng, không vào audit) |
| `campaign.paused` (mới) | Người dùng tạm dừng tay | id, actor user |
| `campaign.resumed` (mới) | Tiếp tục sau tạm dừng | id, trạng thái trước |
| `campaign.cancelled` (mới) | Hủy | id |
| `campaign.stopped` (dùng lại) | Actor `system`: tự tạm dừng hoặc hoàn thành | `reason`: `error_rate`, `channel_down`, `tenant_suspended` (mở rộng ở S6-08), `completed`; giá trị `manual` cũ giữ để đọc, không ghi mới |
| `customer.opt_out_changed` (mới) | Ghi opt-out hoặc nhận lại | `action`, `source`, `reasonCode`; actor `system` khi do từ khóa của khách |

**Outbox** (payload chỉ id + mã): `campaign.status_changed` (`campaignId`, `from`, `to`, `reasonCode`), `customer.opted_out` (`customerId`).

**Job:** `campaign.dispatch` (đã có, `{campaignId}`); `campaign.send` v1 `{recipientId}` trên hàng đợi `send-<channel_account_id>`, ưu tiên `campaign` (thấp nhất). Tin nhắn được tạo trong job ngay trước khi gọi kênh (`erd.md` quyết định 43).

**Kind thông báo/push:** `campaign_pending_approval`, `campaign_decided`, `campaign_auto_paused` (người nhận theo §7.6 mục 5).

**Realtime:** `campaign.changed` (`campaignId`), theo §7.6 mục 6.

**Mã lỗi:**

| Mã | HTTP | Câu hiển thị |
| --- | --- | --- |
| `SEGMENT_IN_USE` | 409 | “Segment đang được campaign sử dụng.” |
| `OUTSIDE_SEND_WINDOW` | 422 | “Giờ bắt đầu nằm ngoài khung giờ gửi.” |
| `TEMPLATE_INVALID` | 422 | “Nội dung có biến không hợp lệ hoặc quá dài.” |
| `CAMPAIGN_KIND_UNAVAILABLE` | 422 | “Loại campaign này chưa được hỗ trợ.” |
| `CAMPAIGN_DISABLED` | 403 | “Gói hiện tại chưa có tính năng Campaign.” |
| `CAMPAIGN_LIMIT_REACHED` | 409 | “Đã đạt giới hạn: tối đa 5 campaign đang lên lịch hoặc đang gửi mỗi cơ sở, 5.000 người nhận mỗi campaign.” |
| `CAMPAIGN_SELF_APPROVAL` | 403 | “Không thể tự duyệt campaign do chính bạn tạo.” |
| `CAMPAIGN_CHANNEL_UNAVAILABLE` | 422 | “Tài khoản Zalo chưa kết nối hoặc không thuộc cơ sở này.” |
| `CAMPAIGN_SEGMENT_UNAVAILABLE` | 422 | “Segment đã lưu trữ, chọn segment khác.” |
| `VERSION_CONFLICT` | 409 | Mã chung đã có: “Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.” |
| `INVALID_TRANSITION` | 409 | Mã chung đã có (§7.2): “Không thể chuyển campaign sang trạng thái này.” |

**Lý do bỏ qua người nhận** (`campaign_recipients.status = skipped`):

| Mã | Nhãn |
| --- | --- |
| `opted_out` | Không nhận campaign |
| `frequency_cap` | Đủ số tin trong 7 ngày |
| `open_conversation` | Đang có hội thoại mở |
| `recent_contact` | Vừa trao đổi trong 24 giờ |
| `no_thread` | Chưa có hội thoại trên Zalo này |
| `merged` | Hồ sơ đã gộp |
| `channel_removed` | Tài khoản Zalo đã gỡ |
| `campaign_cancelled` | Campaign đã hủy |

Không phải lý do bỏ qua: hết khung giờ gửi, campaign tạm dừng, chạm hạn mức khách chưa kết bạn giữ người nhận ở `pending` (Chờ). `failed` mang mã lỗi gửi (`SendErrorCode`).

**Lý do tạm dừng:** `manual`, `error_rate`, `channel_down`, `tenant_suspended`. **Lý do opt-out:** `keyword`, `customer_request`, `entered_by_mistake`.

### 7.8 Campaign chạy liên tục, import/export, timeline (S7)

**1. Campaign chạy liên tục và báo cáo.** Dùng nguyên phạm vi, hành động và luồng duyệt §7.6. Lượt (`campaign_enrollments`), người nhận và báo cáo đều lọc qua campaign cha. Báo cáo theo Q-65 (1a) cần `campaign.create` hoặc `campaign.approve` phủ cơ sở campaign; `report.view` không đủ. Thiếu quyền chức năng → 403, ngoài phạm vi hoặc tenant khác → 404. Tổng nhiều campaign chỉ cộng các campaign trong phạm vi; ô "Lịch từ campaign" **vắng khỏi phản hồi**, không trả 0, khi người gọi không có quyền campaign ở cơ sở nào.

Lịch phát sinh theo Q-63 (a): qua `booking_links.campaign_id`, được tạo trong **7 ngày từ `message_sent_at`**; báo cáo kèm số lịch `completed`. Không xuất người nhận (Q-65 (2a)). Không có route nhận SĐT, Zalo ID hay mã lần nhập làm đối tượng gửi hoặc segment.

**2. Nhập khách.** Quyền mới, nhạy cảm `customer.import`, chỉ có phạm vi `branch`/`all`. Mặc định chỉ Chủ sở hữu có `all`; Quản lý, Sale/KTV/Bác sỹ tắt. **Từ S15-06 (ADR 0003 M6, Q3), `customer.import` chỉ dùng được ở `all`; `branch` coi như không cấp:** xem trước và xác nhận trả 403 `PERMISSION_DENIED`, job lô dừng với `permission_revoked`. Custom role được cấp `branch`/`all` chỉ trong quyền và phạm vi của người cấp, theo chống leo thang §6. **Quyền ở §2 cùng role template đã thêm ở S7-02c (migration 0074)**. Chỉ người tạo được xác nhận; API xác nhận kiểm người tạo còn `active` và quyền `customer.import` hiện tại ở `all` (mất quyền hoặc chỉ còn `branch` → 403). Mỗi lô nhập kiểm lại trong transaction của lô, đọc trực tiếp DB, không dùng cache: `confirmed_by` còn `active` và `customer.import` hiện tại ở `all`. Không đạt → `failed`, `failure_code = 'permission_revoked'`; giữ nguyên lô đã commit và không nhập thêm; audit `customer.imported` ghi cùng transaction đó. Mỗi dòng phải có cơ sở chính trong phạm vi người nhập và trong `branch_ids` chụp lúc xem trước; không hợp lệ hoặc ngoài phạm vi → lỗi dòng `branch_invalid`, không tiết lộ cơ sở. Tối đa **3 lần/ngày/tenant**, **một lần đang chạy/tenant**. Tạm thời không giới hạn tổng số khách theo gói (chủ dự án chốt 28/11/2026; trần theo gói thêm sau, chỉ siết). Hạn mức ngày đếm lần xác nhận theo ngày `Asia/Ho_Chi_Minh`; thêm trần kỹ thuật 20 lần xem trước/ngày/tenant.

**3. Xuất và quyền trên file.** Phạm vi xuất là giao **`customer.view` ∩ `customer.export`**: áp đồng thời cả hai điều kiện SQL; phạm vi `branch` lọc theo thành viên cơ sở của khách (S15-06, ADR 0003 M6, §1), không theo cơ sở chính; bộ lọc cơ sở của yêu cầu xuất cũng vậy. Khi cả hai quyền ở `all`, không có điều kiện cơ sở: file xuất không có cột cơ sở (S15-07). Khách đã gộp không xuất. Phạm vi được chụp lúc yêu cầu; tối đa **20.000 dòng**, **5 lần/ngày/người**. File `.xlsx` chỉ có SĐT che, mọi ô kiểu text; không có lựa chọn xuất SĐT đầy đủ.

Lần nhập và lần xuất **chỉ người tạo** được xem/tải; người khác → 404. Endpoint tải kiểm lại quyền hiện tại (nhập: `customer.import`; xuất: cả `customer.view` và `customer.export` phủ phạm vi đã chụp), trả `Cache-Control: no-store`. URL ký chỉ được cấp cho người tạo sau khi kiểm người tạo và quyền hiện tại; URL không ràng buộc người dùng, ai giữ URL đều tải được trong hạn. Hạn tối đa 300 giây và không quá `file_expires_at`; không lưu, không log, không đưa URL vào payload hoặc audit. Sau `file_expires_at` từ chối tải dù file chưa purge; thời hạn theo `erd.md` quyết định 53 và §9.

Job xuất kiểm tra lại ngay trước khi tạo file rằng người tạo còn `active` và cả `customer.view`, `customer.export` hiện tại đều phủ mọi cơ sở trong `branch_ids`; không đạt → `failed/permission_revoked`.

**4. Timeline "Campaign" (US-CUS-14).** Cần `customer.view` phủ khách. Chỉ hiện tin `sent`/`failed` trên cả chuỗi hồ sơ gộp, không hiện `skipped` hoặc nội dung tin. Tên campaign chỉ hiện khi `campaign.create` hoặc `campaign.approve` phủ cơ sở campaign; không có thì nhãn "Campaign".

**5. Thông báo.** `campaign_ending` gửi 3 ngày trước `ends_at`, một lần cho mỗi giá trị `ends_at`; `campaign_ended` khi campaign kết thúc. Người nhận như `campaign_auto_paused` (§7.6 mục 5), kiểm lại quyền lúc gửi; thông báo theo campaign, không theo từng lượt.

**6. Kiểm thử.** Mọi route và sự kiện mới có đủ bốn ca §8; kiểm cả quyền xem/tải của người tạo, mất quyền trước lúc tải và phạm vi realtime/push.

### 7.9 Mã S7

**Audit** (cùng transaction với thao tác gốc; payload/log/audit chỉ id + mã và các trường số đếm/cờ quy định dưới đây, không dữ liệu khách hay nội dung file/tin):

| Mã | Khi nào | Trường |
| --- | --- | --- |
| `customer.imported` (mới) | Transaction kết thúc lần nhập; actor là người xác nhận (`confirmed_by`); ghi cùng transaction của lô kết thúc hoặc lô phát hiện mất quyền | `status`, `created`, `duplicate`, `invalid` |
| `customer.exported` (dùng lại) | Cùng transaction tạo yêu cầu xuất; audit lỗi thì không tạo yêu cầu | `format: 'xlsx'`, `rowCount` (đếm đồng bộ trong transaction, theo đúng phạm vi và bộ lọc), `branchIds` (= `branch_ids` chụp), `fields` (mảng mã: `name`, `phone`, `tags`, `tier`, `stage`, `source`, `created_at`, `assignees`), `fullPhone: false`; nếu `rowCount > 20000`, trả `EXPORT_LIMIT`, không tạo dòng yêu cầu, không audit |
| `campaign.config_changed` (dùng lại) | Sửa cấu hình campaign | Thêm mã trường `trigger`, `steps`, `endsAt`; không ghi giá trị nội dung |

**Outbox:** `customer.created` v1 (mới) `{customerId, source}`, cùng transaction tạo hồ sơ nguồn `zalo|manual|booking`; không phát cho `import` hoặc hồ sơ do gộp. `appointment.completed` dùng lại. Cả hai có consumer tạo lượt theo `erd.md` quyết định 51, không tạo lượt trong transaction nguồn.

Campaign hết hạn dùng `campaign.stopped` với `reason = 'completed'` (actor `system`); broadcast cũng dùng mã này khi xử lý hết người nhận. Phân biệt theo loại campaign; S7 không thêm reason mới.

**Job** (v1, envelope chuẩn có `tenantId`; worker qua `withTenant`): `campaign.tick` `{campaignId, version, slot}` và feeder `campaign.dispatch` theo quyết định 51; `customer.import` `{importId}`, `customer.export` `{exportId}`, `customer.file_purge` `{kind, id}` theo quyết định 53. Job purge theo quy tắc jobId và hạn ở quyết định 53; endpoint từ chối tải sau hạn.

**Kind thông báo/push:** thêm `campaign_ending`, `campaign_ended` (người nhận và mốc gửi theo §7.8 mục 5).

**Mã lỗi:**

| Mã | HTTP | Câu hiển thị |
| --- | --- | --- |
| `TRIGGER_INVALID` | 422 | “Cấu hình kích hoạt không hợp lệ.” |
| `STEPS_INVALID` | 422 | “Chuỗi cần 2–5 bước, cách 0–60 ngày.” |
| `END_DATE_REQUIRED` | 422 | “Cần chọn ngày kết thúc.” |
| `END_DATE_INVALID` | 422 | “Ngày kết thúc sau ngày bắt đầu, tối đa 90 ngày.” |
| `IMPORT_FILE_INVALID` | 422 | “File sai mẫu .xlsx hoặc quá giới hạn.” |
| `IMPORT_IN_PROGRESS` | 409 | “Đang có lần nhập chạy.” |
| `IMPORT_LIMIT` | 409 | “Hết lượt nhập hôm nay.” |
| `IMPORT_EXPIRED` | 409 | “Lần nhập đã hết hạn, hãy tải file lên lại.” |
| `EXPORT_LIMIT` | 409 | “Vượt giới hạn xuất (20.000 dòng, 5 lần/ngày).” |

**Lý do bỏ qua người nhận** (bổ sung §7.7, `campaign_recipients.status = skipped`):

| Mã | Nhãn |
| --- | --- |
| `expired` | Quá mốc dự kiến 24 giờ |
| `appointment_reverted` | Lịch nguồn không còn hoàn thành |
| `rebooked` | Khách đã có lịch mới |
| `campaign_ended` | Campaign đã kết thúc |
| `steps_changed` | Bước đã bị bỏ khi duyệt lại |
| `replied` | Khách đã trả lời |
| `booked` | Khách đã đặt lịch qua campaign |
| `left_segment` | Khách không còn trong nhóm |

`expired` chỉ áp dụng cho campaign chạy liên tục, khi tin chưa được tạo và `now > due_at + 24 giờ`. `send_expired` (quyết định 43 trong `erd.md`, mọi loại campaign) là recipient `queued` chưa có tin quá 24 giờ kể từ `queued_at` do lỗi hạ tầng. Nếu cả hai điều kiện cùng khớp, xử lý `send_expired` trước `expired`.

**Lý do dừng lượt:** các mã CHECK `campaign_enrollments.stop_reason` trong `erd.md` §16, **trừ `baseline`** (`baseline` chỉ cho lượt `excluded`, không phải `stopped`); các điều kiện dừng theo quyết định 51–52.

**Mã dòng nhập:** `name_required`, `phone_invalid`, `phone_exists`, `phone_duplicate_file`, `branch_invalid`, `birth_date_invalid`, `gender_invalid`, `tag_unknown`, `too_long`. Lỗi dòng chỉ `{row, code}`; payload/log/audit không chứa tên, SĐT, Zalo ID hoặc giá trị dòng nhập.

### 7.10 Kho (S8)

Nguồn: brief §11, §4, §5; `INV-inventory.md` (US-INV-01…14); `erd.md` mục 17, quyết định 54–66. Quyền `inventory.manage` (phạm vi `branch`, `all`; Chủ sở hữu `all`, Quản lý `branch`, role khác tắt) theo Q-71 (a), **mặc định, chưa xác nhận bởi chủ dự án**, được S8-02 thêm vào §2/§3.7; PR này **không sửa** §2/§3. Q-73, Q-75, Q-76, Q-77 cũng theo đề xuất (a), **mặc định, chưa xác nhận bởi chủ dự án**. Quyền `inventory.cost_view` (Chủ sở hữu `all`, Quản lý `branch`, role khác tắt; bật theo gói kho) bảo vệ giá vốn lô (Q-89, Q-92; S25-01a thêm vào §2/§3.7, tenant đã có nhận qua migration 0114).

**1. Thứ tự kiểm.** Thiếu quyền chức năng → 403; gói không có `inventory` → 403 `INVENTORY_DISABLED`; bản ghi ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi (§5). "Phủ kho" theo `erd.md` quyết định 60: `all`, hoặc `branch` có `warehouses.branch_id` trong cơ sở được gán của quyền đó. **Kho tổng** (`branch_id` null) chỉ phạm vi `all` thấy và ghi. Danh mục chung (sản phẩm, nhà cung cấp, định mức, cài đặt) đọc được ở mọi phạm vi, ghi cần `all`. KTV không có `inventory.view`, chỉ `inventory.consume`. Danh sách ≤ 50 dòng/trang, phân trang cursor.

**2. Route → quyền + phạm vi** (tiền tố `/api/inventory`; "view/manage" = `inventory.view` hoặc `inventory.manage`):

| Route | Quyền | Phạm vi / ghi chú |
| --- | --- | --- |
| `GET /products`, `/products/:id`, `/suppliers`, `/suppliers/:id`, `/services/:serviceId/norms`, `/settings` | view/manage | Mọi phạm vi (danh mục toàn spa); `salePriceVnd` chỉ trả khi gọi bằng `inventory.manage` |
| `POST /products`, `PATCH /products/:id`, `POST /products/:id/archive`, `/restore` | `inventory.manage` | `all`; Quản lý `branch` → 403. Không archive nếu đơn `draft`, `approved`, `partially_received` còn tham chiếu sản phẩm; xử lý bằng hủy đơn nháp/đã duyệt hoặc đóng thiếu đơn đã duyệt/nhận một phần; lỗi `PURCHASE_ORDER_OPEN`. `salePriceVnd` đọc/ghi theo `inventory.manage` (`all` khi ghi); sản phẩm `consumable` có giá bán → 422 `SALE_PRICE_CONSUMABLE`. Lỗi khác: `PRODUCT_CODE_TAKEN`, `UNIT_NAME_DUPLICATE`, `BASE_UNIT_LOCKED` |
| `POST/GET …/inventory/product-imports…` (template, preview, status, confirm) | `inventory.manage` | `all`; Quản lý `branch` → 403. Xem trạng thái và xác nhận chỉ người tải lên (người khác → 404). Giá vốn cần `inventory.cost_view` phủ cơ sở của kho, thiếu thì dòng lỗi `cost_forbidden`. Gói không có kho → 403 `INVENTORY_DISABLED`. Tồn đầu kỳ chỉ đi qua phiếu nhập (bất biến 9), không ghi trực tiếp số tồn |
| `POST /suppliers`, `PATCH /suppliers/:id`, `POST /suppliers/:id/archive`, `/restore` | `inventory.manage` | `all` |
| `PUT /services/:serviceId/norms` | `inventory.manage` | `all`; lỗi `NORM_INVALID`, `PRODUCT_ARCHIVED`, `VERSION_CONFLICT` |
| `PUT /settings` | `inventory.manage` | `all` (quyết định 65); lỗi `EXPIRY_DAYS_INVALID`, `VERSION_CONFLICT` |
| `GET /warehouses` | view/manage | Lọc theo phủ kho |
| `POST /warehouses`, `PATCH /warehouses/:id`, `POST /warehouses/:id/archive`, `/restore` | `inventory.manage` | Phủ cơ sở của kho; kho tổng cần `all`; ngoài phạm vi 404. Không archive kho nhận còn đơn `draft`, `approved`, `partially_received` tham chiếu; xử lý bằng hủy đơn nháp/đã duyệt hoặc đóng thiếu đơn đã duyệt/nhận một phần; lỗi `PURCHASE_ORDER_OPEN`. Tồn khác 0 vẫn là `WAREHOUSE_NOT_EMPTY`. Lỗi khác `BRANCH_ARCHIVED`, `WAREHOUSE_NAME_TAKEN` (409) |
| `POST /warehouses/:id/default` | `inventory.manage` | Phủ cơ sở của kho; ngoài phạm vi 404; kho tổng → 400; kho đã lưu trữ → 422 `WAREHOUSE_ARCHIVED` |
| `GET /min-levels?warehouseId=` | view/manage | Phủ kho |
| `PUT /min-levels` | `inventory.manage` | Phủ kho |
| `GET /balances`, `/movements`, `/documents`, `/documents/:id` | view/manage | Phủ kho; phiếu chuyển thấy khi phủ một trong hai kho. Thiếu `inventory.cost_view` hoặc kho ngoài phạm vi cơ sở của `cost_view` → bỏ hẳn khóa giá vốn `unitCostVnd` (cost value) khỏi từng dòng; `supplierLotCode` là mã lô nhà sản xuất, không phải giá vốn, vẫn hiển thị |
| `POST /documents` kind `receipt`, `stocktake`, `disposal`, `transfer` (header `Idempotency-Key`) | `inventory.manage` | Phủ kho; chuyển kho phải phủ **cả hai** kho, thiếu một → 404. Chỉ gửi `unitCostVnd` (cost value) mới cần `inventory.cost_view` đúng phạm vi cơ sở của kho (thiếu hoặc kho ngoài phạm vi → 403); `supplierLotCode` là mã lô nhà sản xuất, không phải giá vốn, nên luôn trả cho người đọc tồn; response thiếu quyền hoặc dòng ngoài phạm vi `cost_view` bỏ hẳn khóa `unitCostVnd`. Lỗi `QUANTITY_INVALID`, `INSUFFICIENT_STOCK`, `LOT_EXPIRY_MISMATCH`, `LOT_COST_MISMATCH`, `LOT_CODE_RESERVED`, `LOT_CODE_TOO_LONG`, `TRANSFER_SAME_WAREHOUSE`, `WAREHOUSE_ARCHIVED`, `PRODUCT_ARCHIVED`, `IDEMPOTENCY_KEY_REUSED` |
| `POST /documents` kind `consumption` | `inventory.consume` | `branch` hoặc `all` phủ kho; `appointmentId` không bắt buộc |
| `POST /documents/:id/reversal` | `inventory.manage` | Phủ mọi kho của phiếu. Lỗi `REVERSAL_NOT_ALLOWED`, `ALREADY_REVERSED`, `INSUFFICIENT_STOCK` |
| `GET /appointments/availability` | `inventory.consume` | Mọi phạm vi; nạp lại quyền trong transaction tenant, kiểm quyền trước gói `inventory`, chỉ trả `{enabled:true}`. Không nhận lịch/cơ sở, không trả dữ liệu tài nguyên; `Cache-Control: no-store`. Thiếu quyền → 403 `PERMISSION_DENIED`; gói tắt → 403 `INVENTORY_DISABLED` |
| `GET /appointments/:appointmentId/consumption-options` | `inventory.consume` | `assigned`: chỉ lịch do user thực hiện và chỉ định mức; `branch` phải phủ cơ sở lịch; `all`. Lịch ngoài phạm vi/tenant hoặc UUID sai → 404; trạng thái ngoài `checked_in`/`in_progress`/`completed` → 409. Mặc định và `includeExtra=false` giữ nguyên phản hồi cũ, không có `extraMaterials`. Tra cứu bổ sung chỉ bật bằng `includeExtra=true` và chỉ với `all` hoặc `branch` phủ đúng cơ sở lịch; quyền đọc (`inventory.view`/`manage`) hoặc grant ở cơ sở khác không mở rộng phạm vi. `q` tối đa 200 ký tự, tìm chữ/mã không phân biệt hoa thường theo nghĩa đen; `cursor` opaque; `limit` mặc định 20, tối đa 50. Tham số sai hoặc `q`/`cursor`/`limit` khi chưa bật `includeExtra=true` → 400; `assigned`/`own` không được tra cứu bổ sung → 403. Trang chỉ gồm sản phẩm tiêu hao đang dùng; lô của định mức và trang hiện tại lấy từ kho đang dùng thuộc cơ sở lịch, không có số lượng tồn, giá hoặc dữ liệu khách. `Cache-Control: no-store` |
| `POST /appointments/:appointmentId/consumption` | `inventory.consume` | `assigned`: user là `performer_user_id`, lịch `checked_in`, `in_progress` hoặc `completed` (khác → 409 `APPOINTMENT_NOT_IN_SERVICE`), kho thuộc cơ sở lịch, chỉ sản phẩm trong định mức (ngoài → 422 `PRODUCT_NOT_IN_NORM`); `branch` phủ cơ sở lịch; `all`. Lịch/kho ngoài phạm vi → 404. Gửi bằng `Idempotency-Key`, body có `warehouseId` và `lines` với `enteredUnit`/`enteredQuantity`; không thay đổi hành vi POST hiện tại |
| `GET /appointments/:appointmentId/deduction` | `inventory.consume` theo dòng trên, hoặc view/manage `branch`/`all` phủ cơ sở lịch | Xác thực ở controller, service kiểm any-of với quyền mới nạp trong transaction tenant, rồi kiểm gói. Tách phạm vi consume khỏi phủ cơ sở của view/manage: `assigned` chỉ người thực hiện; quyền đọc ở cơ sở khác không mở rộng quyền này. Consume-only (kể cả `branch`/`all`) cần lịch `checked_in`, `in_progress`, `completed`, khác → 409 `APPOINTMENT_NOT_IN_SERVICE`; view/manage phủ cơ sở được đọc mọi trạng thái lịch. ID sai/không tồn tại/tenant khác/ngoài phạm vi → 404; thiếu chức năng → 403; gói tắt → 403 `INVENTORY_DISABLED`. Chỉ trả `{appointmentId,status}`, `Cache-Control: no-store` |
| `GET /purchase-orders`, `/purchase-orders/:id` | view/manage | Phủ kho nhận |
| `POST /purchase-orders`, `PATCH /purchase-orders/:id`, `POST /purchase-orders/:id/approve`, `/cancel`, `/close` | `inventory.manage` | Phủ kho nhận (kho tổng `all`). Tự duyệt bị cấm theo cấu hình → 403 `SECOND_APPROVER_REQUIRED`; lỗi `PURCHASE_ORDER_NOT_EDITABLE`, `INVALID_TRANSITION`, `VERSION_CONFLICT` |
| `POST /purchase-orders/:id/receipts` (`Idempotency-Key`, `request_hash`; ≥ 1 dòng) | `inventory.manage` | Phủ kho nhận (kho tổng `all`). Cùng key/hash trả receipt cũ, không cộng lại; khác hash → 409 `IDEMPOTENCY_KEY_REUSED`; vượt số đặt → 422 `RECEIVE_EXCEEDS_ORDERED`. Chỉ gửi `unitCostVnd` (cost value) mới cần `inventory.cost_view` đúng phạm vi cơ sở của kho nhận (thiếu hoặc kho ngoài phạm vi → 403); `supplierLotCode` là mã lô nhà sản xuất, không phải giá vốn, nên luôn trả cho người đọc tồn; response thiếu quyền hoặc dòng ngoài phạm vi `cost_view` bỏ hẳn khóa `unitCostVnd`; lỗi `LOT_COST_MISMATCH` (409), `LOT_CODE_RESERVED`, `LOT_CODE_TOO_LONG` (422) |
| `GET /purchase-orders/:id/receipt-lot?productId=&lotCode=` | `inventory.manage` | Phủ kho nhận (kho tổng `all`); sản phẩm phải thuộc đơn, sai/ngoài phạm vi/tenant khác → 404. Mã lô chính xác, phân biệt hoa thường, dài 1–40; query sai → 400. Chỉ đơn `approved`/`partially_received`; trạng thái khác → 409. Gói tắt → 403 `INVENTORY_DISABLED` trước kiểm query; kho/sản phẩm lưu trữ → 422. Chỉ trả `{exists,expiryDate}`, `Cache-Control: no-store`; không ghi tồn, phiếu, audit hay outbox |
| `GET /alerts`, `GET /pending-issues` | view/manage | Phủ kho; phiếu cần xử lý có `warehouse_id` null chỉ `all` thấy |
| `POST /pending-issues/:id/retry`, `/dismiss` | `inventory.manage` | Phủ kho (null → `all`). Retry phiếu không có kho dùng kho mặc định hiện tại của cơ sở; thiếu kho → 409 `DEFAULT_WAREHOUSE_REQUIRED`. Lỗi `PENDING_ISSUE_RESOLVED`, `INSUFFICIENT_STOCK` |

Trạng thái deduction được chiếu chỉ đọc theo thứ tự: cài đặt `auto_deduct_enabled` hiện tại tắt hoặc chưa có → `off`; còn `stock_pending_issues` chưa có resolution (kể cả kho null) → `pending`; có phiếu nguồn `auto_deduct`/`auto_retry` **và có movement** → `deducted`; còn lại → `none`. Phiếu thủ công, phiếu tự động rỗng, claim rỗng không tính là đã trừ; issue đã retry/dismiss không còn pending. Không trả thông tin khách, sản phẩm, kho, số lượng, giá vốn; GET không ghi claim, cài đặt, ledger, tồn, lịch/version, audit hay outbox.

**Giá vốn lô (`inventory.cost_view`, Q-89/Q-92).** Khóa giá vốn `unitCostVnd` (cost value) bị **bỏ hẳn** (không trả `null`) khỏi từng dòng/response của `GET /balances`, `GET /movements`, `GET /documents/:id` và `POST /documents`, `POST /purchase-orders/:id/receipts` khi người gọi thiếu `inventory.cost_view` hoặc kho của dòng nằm ngoài phạm vi cơ sở của `cost_view` (kho tổng cần `all`); gửi `unitCostVnd` để ghi cũng cần quyền này đúng phạm vi cơ sở của kho (thiếu hoặc ngoài phạm vi → 403). `supplierLotCode` là mã lô nhà sản xuất, không phải giá vốn, nên vẫn hiển thị/trả cho mọi người đọc tồn. Một lô có một giá vốn bất biến; nhập lại cùng lô khác giá vốn → 409 `LOT_COST_MISMATCH` (CHECK `stock_lots_cost_match`, §7.11). Mã lô nhà sản xuất không được bắt đầu bằng `NB-` (422 `LOT_CODE_RESERVED`) và dài tối đa 40 ký tự (422 `LOT_CODE_TOO_LONG`). Giá bán sản phẩm (`salePriceVnd`) theo `inventory.manage`, không cần `inventory.cost_view`.

**3. Tổng quan và push.** `GET /api/dashboard` "Lưu ý hôm nay" thêm `inventory.lowStock`, `inventory.expiring` khi người gọi có view/manage, đếm theo phạm vi; không có quyền → **không có khóa** (không trả 0). Push và thông báo `inventory_alert` chỉ tới user có `inventory.manage` phủ kho có cảnh báo, kiểm lại lúc gửi và lúc mở (mất quyền → 404); nội dung chỉ số đếm (`erd.md` quyết định 64).

**4. Kiểm thử.** Mọi route có đủ bốn ca §8, thêm ca gói không có `inventory`, kho tổng với phạm vi `branch`, chuyển kho thiếu một đầu và KTV `assigned` với lịch của người khác. Không route nào nhận số tồn để ghi đè (bất biến 9); không route bán hàng.

### 7.11 Mã S8

**Audit** (cùng transaction với thao tác gốc; chỉ id, mã và số đếm; không liên hệ nhà cung cấp, không ghi chú tự do, không tên khách):

| Mã | Khi nào | Trường |
| --- | --- | --- |
| `inventory.product_changed` | Tạo, sửa, lưu trữ, khôi phục sản phẩm | `action` (`create`, `update`, `archive`, `restore`), `fields` (mã cột; gồm `sale_price_vnd` khi đổi giá) |
| `inventory.product_price_changed` | Đổi giá bán sản phẩm | `fromVnd`, `toVnd` (nullable) |
| `inventory.product_catalog_imported` | Xác nhận import sản phẩm + tồn đầu kỳ | `status`, `created`, `updated`, `invalid`, `documents`, `stockLines` (chỉ đếm) |
| `inventory.supplier_changed` | Như trên với nhà cung cấp | `action`, `fields` (không giá trị) |
| `inventory.warehouse_changed` | Như trên với kho, hoặc đổi kho mặc định | `action` (`create`, `update`, `archive`, `restore`, `set_default`), `branchId` |
| `inventory.norms_replaced` | Thay bộ định mức dịch vụ | `serviceId`, `lineCount` |
| `inventory.settings_changed` | Đổi cài đặt kho | `fields` |
| `inventory.min_levels_changed` | Lưu mức tối thiểu | `warehouseId`, `count` |
| `inventory.document_posted` | Mọi phiếu kho trừ `source='auto_deduct'`, gồm nhập theo đơn (`purchase_receipt`) và `auto_retry` | `documentId`, `kind`, `source`, `lineCount`, `warehouseIds`, `appointmentId?`; phát cùng audit workflow tương ứng |
| `inventory.document_reversed` | Đảo phiếu | `documentId`, `reversalId` |
| `inventory.purchase_order_changed` | Tạo, sửa, duyệt, hủy, đóng đơn thiếu | `action` (`create`, `update`, `approve`, `cancel`, `close`) |
| `inventory.purchase_order_received` | Mỗi lần nhận hàng; phát thêm cùng `inventory.document_posted` | `purchaseOrderId`, `documentId`, `lineCount`, `status` |
| `inventory.auto_deducted` | Tự trừ (actor `system`), kể cả đường không có kho mặc định không tạo receipt document | `appointmentId`, `documentId` nullable, `reasonCode` (`no_default_warehouse` hoặc null), `lineCount`, `deductedCount`, `pendingCount`; count là số dòng định mức: không kho ghi `documentId = null`, `reasonCode = no_default_warehouse`, `deductedCount = 0`, `pendingCount = lineCount`; không định mức ghi ba count bằng 0 và `reasonCode = null` |
| `inventory.pending_issue_resolved` | Trừ lại hoặc bỏ qua phiếu cần xử lý; trừ lại phát thêm `inventory.document_posted` cho phiếu `auto_retry` | `pendingIssueId`, `outcome` |

**Outbox:** không sự kiện mới; dùng `appointment.completed` v1 (payload không thêm field, `erd.md` quyết định 62). **Job** (v1, envelope chuẩn có `tenantId`; worker qua `withTenant`): `inventory.reconcile` `{slot}`, `inventory.alert` `{day}` (`erd.md` quyết định 63, 64). **Kind thông báo/push:** `inventory_alert`.

**Hợp đồng boot/recovery cần triển khai ở S8-12/S8-13:** phase này chỉ tài liệu, chưa triển khai runtime hay migration cho recovery. Nguồn UUID là tệp cấu hình triển khai bền do vận hành quản lý, đề xuất trên host `/var/lib/spamkt/inventory/recovery-tenants.txt`, sao lưu/khôi phục cùng cấu hình triển khai. Mount **thư mục** `/var/lib/spamkt/inventory` vào `/etc/spamkt/inventory` chỉ đọc trong inventory worker để thấy được thay tệp bằng rename. Module config phải kiểm bằng zod setting đường dẫn tuyệt đối bắt buộc `INVENTORY_RECOVERY_TENANTS_FILE`, giá trị đề xuất `/etc/spamkt/inventory/recovery-tenants.txt`; worker chỉ đọc đường dẫn qua module config. Tệp UTF-8, một UUID tenant hợp lệ mỗi dòng; chuẩn hóa chữ thường, từ chối UUID sai hoặc trùng và tệp rỗng.

Vận hành ghi UUID vào tệp trước khi gọi `provision_tenant`, giữ cả tenant đã suspend; thay đổi vòng đời và khôi phục triển khai phải bao gồm tệp này. Mỗi cập nhật: ghi tệp tạm cùng thư mục, kiểm toàn bộ định dạng/UUID và đối chiếu hồ sơ provisioning, rồi atomic rename; worker không có quyền ghi. Chỉ gỡ UUID sau khi quy trình xóa tenant hoàn tất và đã đối soát hồ sơ; không gỡ do tenant tạm không truy cập được. Đối soát vận hành sau mỗi provisioning/thay đổi vòng đời và hằng ngày với hồ sơ provisioning để phát hiện tenant đã provision nhưng thiếu trong tệp hoặc UUID không còn khớp; sửa tệp/quy trình và chạy lại recovery khi có sai lệch.

Khi khởi động, worker đọc và kiểm toàn bộ tệp trước khi recovery; thiếu setting/tệp, không đọc được hoặc nội dung không hợp lệ phải báo lỗi và không đạt readiness. Mỗi 60 giây mở lại tệp theo đường dẫn, kiểm toàn bộ rồi mới thay snapshot và chạy recovery cho từng UUID, kể cả tenant đã suspend. Trong `withTenant(tenantId)`, đọc gói bền và `inventory_settings` của chính tenant trước khi hẹn/khôi phục idempotent các slot `inventory.reconcile`/`inventory.alert` theo `erd.md` quyết định 63–64. Runtime không dò tenant bằng quét bảng tenant/claim, Redis hay `.cook2`; không cấp grant toàn cục hoặc ngoại lệ RLS mới cho `spa_app`.

Refresh lỗi thì giữ snapshot hợp lệ cuối để tiếp tục thử tenant đã biết, đánh dấu recovery suy giảm và thử đọc lại mỗi 60 giây. Tenant không tồn tại/đã xóa/không truy cập được, lỗi đọc gói/settings hoặc lỗi enqueue phải được đánh dấu tenant/slot chưa phục hồi, phát cảnh báo và thử lại ở vòng 60 giây kế tiếp; vẫn xử lý các tenant khác. Không âm thầm bỏ qua lỗi, xóa UUID lỗi hay báo recovery hoàn tất khi còn lỗi cấu hình/tenant/slot. Cảnh báo vận hành chỉ gồm UUID đã hợp lệ (nếu có), loại job/slot và mã lỗi cố định; không ghi nội dung tệp, dòng UUID sai, lỗi thô hoặc dữ liệu nhạy cảm.

**Mã lỗi:**

| Mã | HTTP | Câu hiển thị |
| --- | --- | --- |
| `INVENTORY_DISABLED` | 403 | “Gói hiện tại chưa có tính năng kho.” |
| `PRODUCT_CODE_TAKEN` | 409 | “Mã sản phẩm đã được dùng.” |
| `UNIT_NAME_DUPLICATE` | 422 | “Tên đơn vị bị trùng.” |
| `BASE_UNIT_LOCKED` | 409 | “Sản phẩm đã có sổ kho, không đổi được đơn vị gốc.” |
| `PRODUCT_ARCHIVED` | 422 | “Sản phẩm đã lưu trữ.” |
| `SALE_PRICE_CONSUMABLE` | 422 | “Sản phẩm tiêu hao không có giá bán.” |
| `SUPPLIER_ARCHIVED` | 422 | “Nhà cung cấp đã lưu trữ.” |
| `NORM_INVALID` | 422 | “Định mức không hợp lệ.” |
| `BRANCH_ARCHIVED` | 422 | “Cơ sở đã ngừng hoạt động.” |
| `WAREHOUSE_ARCHIVED` | 422 | “Kho đã lưu trữ.” |
| `WAREHOUSE_NOT_EMPTY` | 409 | “Kho còn hàng, chưa lưu trữ được.” |
| `PURCHASE_ORDER_OPEN` | 409 | “Còn đơn đặt hàng đang mở tham chiếu sản phẩm hoặc kho này.” |
| `QUANTITY_INVALID` | 422 | “Số lượng không hợp lệ.” |
| `INSUFFICIENT_STOCK` | 409 | “Không đủ tồn kho.” (kèm `lines: [lineNo]`) |
| `LOT_EXPIRY_MISMATCH` | 409 | “Hạn dùng khác hạn đã ghi của lô này.” |
| `LOT_COST_MISMATCH` | 409 | “Giá vốn khác giá vốn đã ghi của lô này.” |
| `LOT_CODE_RESERVED` | 422 | “Mã lô không được bắt đầu bằng NB-.” |
| `LOT_CODE_TOO_LONG` | 422 | “Mã lô tối đa 40 ký tự.” |
| `TRANSFER_SAME_WAREHOUSE` | 422 | “Kho nhận phải khác kho xuất.” |
| `REVERSAL_NOT_ALLOWED` | 409 | “Phiếu này không đảo được.” |
| `ALREADY_REVERSED` | 409 | “Phiếu đã được đảo.” |
| `APPOINTMENT_NOT_IN_SERVICE` | 409 | “Lịch hẹn chưa check-in hoặc đã đóng.” |
| `PRODUCT_NOT_IN_NORM` | 422 | “Sản phẩm không có trong định mức dịch vụ.” |
| `PURCHASE_ORDER_NOT_EDITABLE` | 409 | “Chỉ sửa được đơn nháp.” |
| `SECOND_APPROVER_REQUIRED` | 403 | “Người tạo đơn không được tự duyệt.” |
| `RECEIVE_EXCEEDS_ORDERED` | 422 | “Số nhận vượt số đặt.” |
| `PENDING_ISSUE_RESOLVED` | 409 | “Mục này đã được xử lý.” |
| `DEFAULT_WAREHOUSE_REQUIRED` | 409 | “Cần cấu hình kho mặc định cho cơ sở trước khi trừ lại.” |
| `EXPIRY_DAYS_INVALID` | 422 | “Ngưỡng hạn dùng từ 7 đến 180 ngày.” |
| `VERSION_CONFLICT` | 409 | “Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.” |
| `INVALID_TRANSITION` | 409 | “Không thể chuyển trạng thái theo yêu cầu.” |
| `IDEMPOTENCY_KEY_REUSED` | 409 | “Khóa yêu cầu đã được dùng cho nội dung khác.” |

Dùng lại các mã chung `VERSION_CONFLICT`, `INVALID_TRANSITION` và `IDEMPOTENCY_KEY_REUSED` (`erd.md` quyết định 58).

### 7.12 App khách hàng (thiết kế, đồng bộ 07/12/2026)

Nguồn: `decisions/2026-12-07-customer-app-unified.md` U1–U16 > ADR 0002 cập nhật; gói nhiều dịch vụ + catalog gói theo [G1–G5](decisions/2026-12-16-multi-service-packages.md) (16/12/2026); mặc định kỹ thuật báo cáo cuối `reports/customer-app-final-plan-2026-12-07.md` §2; dữ liệu/khóa/GRANT theo `erd.md` §18. Nguồn này thay các tóm tắt cũ về link/chat/tự hủy; quyền Q-82, hiển thị Q-78, nhắc gia hạn Q-83 **đã chốt** ở `decisions/2026-12-07-customer-app-owner-answers.md` (A3–A5, thắng khi mâu thuẫn). S10-27 sở hữu task definitions; phụ thuộc S11-02 schema, S11-03…06 auth/liên kết/mã quầy, S12 booking/push, S13 clinical. Ba quyền mục 1 đã có trong danh mục và template (S10-02a); route chưa triển khai.

**1. Quyền mới cho nhân viên.** U14 chốt chỉ Owner/Manager được cài đặt chung; scope/grant dưới đã chốt (A4). Riêng chọn sender chỉ Owner, không cấp Manager/custom role.

| Quyền | Phạm vi | Chủ sở hữu | Quản lý | Bác sỹ | Sale | KTV | Ghi chú |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `portal.settings` | `branch`, `all` | `all` | `branch` | — | — | — | toàn tenant cần `all`; công bố/liên hệ cơ sở cần phủ cơ sở; sender thêm kiểm Owner |
| `customer.portal_invite` | `assigned`, `branch`, `all` | `all` | `all` | — | `assigned` | — | cấp mã/QR tại quầy, thu hồi phiên; phủ khách như `customer.view`; không link đăng nhập |
| `customer.portal_code_view` | `all` | `all` | `all` | — | — | — | xem lại 6 chữ số mã quầy còn hiệu lực (S24-03a); `systemOnly` + `sensitive`: chỉ Chủ sở hữu và Quản lý (trigger `role_permissions_protect_owner`, migration 0113; Quản lý chỉ `all`), custom role không giữ được; cột `code_enc` bị xóa khi mã dùng/hủy/hết hạn |
| `customer.package` | `assigned`, `branch`, `all` | `all` | `all` | — | `assigned` | — | tạo/sửa/hủy/chỉnh tay gói; xem gói theo `customer.view` |

Chỉ số buổi, đánh dấu "Chỉ nội bộ": `customer.clinical.note` (có sẵn). Khi triển khai grant được chốt: tenant cũ qua migration (mẫu `0078_s8_inventory_manage_grant.sql`), tenant mới qua `provision_tenant`; custom role không tự đổi; chống leo thang/xóa cache như §6. Không nới quyền platform/gateway. Catalog gói dịch vụ (S13-08, G3) **không thêm quyền mới**: quản trị/import dùng `booking.settings` (`all`, như danh mục dịch vụ Q-40 (1a)); công bố dùng `portal.settings`; bán/chỉnh gói khách giữ `customer.package`.

**2. Thứ tự kiểm (route nhân viên).** Thiếu quyền chức năng → 403; gói không có `customer_app` → 403 `PORTAL_DISABLED`; ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi.

| Route (nhân viên) | Quyền | Phạm vi / ghi chú |
| --- | --- | --- |
| `GET /api/portal-settings` | `portal.settings` | mọi phạm vi; dòng cơ sở lọc theo phủ cơ sở |
| `PUT /api/portal-settings` (thương hiệu, bật app, giá, nhắc), `PUT /api/portal-settings/services/:id`, `POST /api/portal-settings/assets` | `portal.settings` | `all`; cài đặt chung chỉ Owner/Manager (U14) |
| `PUT /api/portal-settings` chứa `sender_channel_account_id` | `portal.settings` | `all` **và Owner**; FK cùng tenant, chỉ account `zalo_personal` sẵn có, active/connected; không tạo account mới |
| `PUT /api/portal-settings/branches/:id` | `portal.settings` | phủ cơ sở; ngoài → 404 |
| `POST /api/customers/:id/portal/code`, `POST /api/customers/:id/portal/revoke`, `GET /api/customers/:id/portal` | `customer.portal_invite` (GET: `customer.view`) | phủ khách; code/QR một lần 15 phút, bound tenant/SĐT/purpose/hồ sơ/issuer; không bỏ qua quy tắc liên kết |
| `POST /api/customers/:id/portal/code/:codeId/reveal` (S24-03a2) | `customer.portal_code_view` | phủ khách như `customer.view`; trả 6 chữ số mã quầy còn hiệu lực (`no-store`), ghi audit `portal.code_revealed` cùng transaction, không chứa mã; mã đã dùng/thay/hết hạn → 409 `PORTAL_CODE_UNAVAILABLE`; `POST .../code` chỉ trả `masked: "XXXXXX"` + `codeId` |
| `POST /api/conversations/:id/portal-code` (S24-03a3) | `customer.portal_invite` + `chat.send` | hội thoại trong phạm vi `chat.send`, khách của hội thoại trong phạm vi `customer.portal_invite`; chỉ hội thoại 1-1 có khách trên tài khoản `zalo_personal` đang kết nối; server cấp mã 5 phút, niêm `{mã, uid}` và gửi qua hàng đợi xác minh của tài khoản đó; trả `masked` + `delivery`, không trả mã; thiếu quyền → 403, ngoài phạm vi → 404; audit `portal.code_issued`, `portal.code_delivered` |
| `GET /api/customers/:id/packages` | `customer.view` | phủ khách |
| `POST /api/customers/:id/packages` (body: `title`, `items` 1–10 × `{serviceId, sessionsIncluded}` nhập tay (V8, S31-01; không nhận `priceVnd`), hoặc `catalogPackageId` (S25-07; khi đó `items` tối đa 5 dòng): server chép gói catalog `active` làm snapshot trong cùng transaction, `title`/`referencePriceVnd`/số buổi gửi kèm thì thắng, bộ dịch vụ phải trùng gói mẫu (lệch → 400); gói mẫu lưu trữ/không có/khác tenant → 404 cùng body, có dịch vụ đã lưu trữ → 422 `PACKAGE_SERVICE_UNAVAILABLE`), `GET /api/customer-package-templates` (S25-07; `customer.package` + gói có app khách; gói catalog `active` có đủ dịch vụ `active`, tối đa 300, chỉ tên/giá tham khảo/dòng, `no-store`), `PATCH …/packages/:pid` (`items` 1–10 dòng, không nhận `priceVnd`; gói đã bán theo giá dòng thì đổi dòng hoặc `referencePriceVnd` → 409 `PACKAGE_PRICED`), `POST …/packages/:pid/cancel`, `POST …/packages/:pid/usages` (chọn dòng `itemId`), `POST …/packages/:pid/usages/:uid/reverse` | `customer.package` | phủ khách; gói gắn cơ sở cần phủ cơ sở đó; đã có lượt → mọi đổi dòng 409 `PACKAGE_IN_USE` |
| `GET/POST /api/service-packages`, `PATCH …/service-packages/:id` (sửa định nghĩa, thay bộ dòng khi gói `active`), `GET …/service-packages/imports/template`, `POST …/service-packages/imports`, `GET …/service-packages/imports/:id`, `POST …/service-packages/imports/:id/confirm`, ảnh gói `POST …/service-packages/image-uploads`, `POST …/service-packages/:id/image`, `POST …/service-packages/:id/image/remove` (S13-08b) | `booking.settings` | `all` (danh mục toàn spa, Q-40 (1a)); không có route xóa gói, lưu trữ = `archived` |
| `GET/POST /api/vouchers`, `PATCH …/vouchers/:id` (S32-04: danh mục voucher trả trước: tên, mệnh giá, giá bán, hạn dùng theo ngày tùy chọn; sửa, lưu trữ/khôi phục bằng `status`; tên duy nhất không phân biệt hoa thường giữa voucher `active`, tối đa 100 `active`, giá bán cao hơn mệnh giá chỉ kèm cảnh báo `SALE_PRICE_ABOVE_FACE_VALUE`) | `booking.settings` | `all` (danh mục toàn spa); không có route xóa voucher, lưu trữ = `archived`; bản lưu trữ chỉ khôi phục được (409 `VOUCHER_ARCHIVED`) |
| `GET /api/voucher-options` (S32-06: danh sách voucher để bán: `id`, tên (che SĐT), mệnh giá, giá bán, hạn dùng theo ngày; `no-store`) | `customer.order` | mọi phạm vi (danh mục toàn spa); chỉ voucher `active`, không trả `version`/trạng thái |
| `PUT /api/portal-settings/packages/:id` (ảnh gói thuộc danh mục: dòng `booking.settings` ở trên, không qua `asset-uploads`) | `portal.settings` | `all`; công bố gói lên app khách, đúng khuôn công bố dịch vụ |
| `PUT /api/customers/:id/clinical/sessions/:appointmentId/metrics`, `PUT /api/customers/:id/clinical/visibility` | `customer.clinical.note` | phủ khách; cần đồng ý `clinical_data` |

**3. Route của khách** (`/api/portal`). Tenant chỉ theo Host đã kiểm, không theo `tenantId`/`spaId` client. Không quyền nhân viên `module.action`; app cần gói + bật + tenant không tạm ngưng, khác → 404 `PORTAL_UNAVAILABLE` thống nhất. Mọi ghi vẫn qua SameOriginGuard; account guard không nhận staff JWT, cookie khách không xác thực route staff. Cookie `spa_portal` HttpOnly/Secure/SameSite=Lax/Path `/api/portal`, tách cookie/phiên nhân viên.

| Route khách (prefix `/api/portal`) | Chủ thể / hợp đồng |
| --- | --- |
| `GET public/home`, `public/branches`, `public/branches/:id`, `public/services`, `public/services/:id`, `public/packages`, `public/packages/:id`, `public/slots`, `public/manifest` | công khai chỉ allowlist mục đã công bố; không giữ chỗ; chưa công bố → 404 |
| `POST auth/start` | `{phone, purpose: register\|reset}`; mọi số đúng cú pháp cùng 202/body/thời gian trung tính, kể cả hết quota/không account/CRM/Zalo; nền rate limit HMAC theo SĐT/IP/tenant trước lookup/gửi |
| `POST auth/verify` | mã đúng → ticket ngắn hạn một lần; bound tenant/SĐT/purpose + source/issuer/sender/account/customer của mã; lỗi proof thống nhất; remote 6 số, 5 phút, 5 sai, resend 60 giây; quầy 15 phút |
| `POST auth/register` | ticket `register` + họ tên/mật khẩu/đồng ý điều khoản (lưu phiên bản); SĐT từ proof, không từ body làm bằng chứng; tiêu ticket nguyên tử cùng tạo account/credentials và customer/identity hoặc tự liên kết theo SĐT/Zalo ID (A1) |
| `POST auth/login` | SĐT + mật khẩu Argon2id; lỗi thống nhất, rate limit/lockout tăng dần; cấp session account hạn tuyệt đối 90 ngày |
| `POST auth/reset` | ticket `reset`, account/SĐT đích từ server; tiêu ticket, đổi hash/timestamp trigger, thu hồi mọi phiên cũ cùng transaction; không hồi sinh khi bật app/quyền |
| `POST auth/logout` | account guard + session hợp lệ; thu hồi đúng phiên vĩnh viễn |
| `GET me` | account guard, 401 `PORTAL_SESSION_INVALID` nếu phiên hết hạn/thu hồi/cutoff; trả thông tin tối thiểu của hồ sơ đã liên kết, SĐT che |
| `GET me/packages`, `me/packages/:id`, `me/appointments`, `me/appointments/:id` | account guard + customer ownership đã liên kết ở server; lọc mọi truy vấn theo customer đó, khác khách/tenant → 404 |
| `POST auth/change-password` | account guard (phiên khách); chứng minh bằng mật khẩu hiện tại, sai → 400 `PORTAL_CURRENT_PASSWORD_INVALID` (không 401) và tính vào khóa đăng nhập; đúng thì đặt mật khẩu mới, thu hồi các phiên khác (giữ phiên hiện tại), audit `portal.password_changed`; giới hạn 20 lần/10 phút/IP |
| `GET public/home` | công khai; `features.phase2` = gói có `customer_app` và `customer_app_phase2` |
| `GET me/packages/:id/sessions` | như `me/packages/:id`: phiên khách + ownership theo customer (kể cả hồ sơ đã gộp); chỉ buổi đã dùng (không lý do, người thao tác, giá, ghi chú); khác khách/tenant hoặc id lạ → 404 |
| `GET me/packages/:id/clinical`, `POST me/consents` | guard + linked customer; clinical cần cả `clinical_data` và `portal_clinical_view` granted; thiếu → 403 `CONSENT_REQUIRED`; consent app chỉ tác động `portal_clinical_view` của chính khách |
| `GET me/consents` | guard + linked customer; trả trạng thái `portal_clinical_view` mới nhất, `clinical_data` đã cấp chưa, nhãn văn bản hiện hành; không audit |
| `POST me/consents` (S13-04a) | như trên; idempotent: lặp lại trạng thái hiện tại trả 200, không ghi dòng `consents` và không audit; thay đổi thật = 1 dòng `consents` (`customer_app`, `recorded_by` NULL) + 1 audit actor `customer`, cùng transaction; `textVersion` lệch nhãn hiện hành → 409 `CONSENT_TEXT_CHANGED`; tenant chưa có nhãn hợp lệ → 409 `CONSENT_TEXT_NOT_CONFIGURED` (rút lại vẫn được) |
| `POST me/holds`, `me/appointments`, `me/appointments/:id/accept-proposal` | guard + ownership customer hợp lệ ở server trước hold 15 phút; kiểm lại công bố/khả dụng, idempotency; nguồn `customer_app`; không tự hủy |
| `POST me/push-subscriptions`, `DELETE me/push-subscriptions` | account guard, bind account + session server-side, không nhận customerId để chọn audience |

Liên kết CRM (A1/A17, [A1–A17](decisions/2026-12-07-customer-app-owner-answers.md)): mã đúng là đủ, tự liên kết theo SĐT → `zalo_uid` trên tài khoản gửi → `globalId` từ proof server trong tenant → tạo mới; không đối chiếu tên/ngày sinh; account luôn có `customer_id`. Các định danh có sẵn phải trỏ cùng hồ sơ giữ lại; xung đột trả lỗi trung tính, không gộp/ghi đè/cấp phiên vào hồ sơ tranh chấp. V1 không route gỡ liên kết. Các API riêng tư dùng `withTenant` + predicate linked customer server-side, RLS một mình không đủ; chung hồ sơ không mở quyền chat trên account/cơ sở khác. Quyền (A4) đã chốt; cài mặc định hiển thị dữ liệu da và chọn tài khoản gửi chỉ Chủ sở hữu (A3). Từ S15 theo A12: Quản lý `all` cho `customer.view|edit|clinical.view|clinical.note|phone.full|portal_invite|package`.

Proof lưu HMAC keyed (code) / digest secret ngẫu nhiên mạnh (ticket); mã/ticket consumed/invalidated/hết hạn không replay, bindings/purpose bất biến, tiêu thụ nguyên tử. Không lưu bản rõ trong message bền/outbox/log/audit/history/preview/echo (kể cả echo sớm); queue dùng đường secret tạm thời bảo vệ riêng. Reset/revoke/logout/gộp cắt phiên vĩnh viễn; app tắt chặn truy cập, không phục hồi phiên đã thu hồi.

**4. Push và giao nhận.** Sender đã chọn chỉ gửi mã; tin tự động về lịch đi qua Zalo khách chat gần nhất trong danh sách của cơ sở có lịch, chưa chat thì Zalo mặc định của cơ sở (A15); UID gắn account, cache tenant/account/SĐT, lookup ≤ 30/giờ/account; mọi gửi queue per-account dưới chat tay. Không sẵn sàng/hết quota → phản hồi trung tính/mã quầy, trạng thái giao nhận thực tế và nhãn "Chưa báo khách"; queued không đồng nghĩa đã báo. Push khách chỉ lịch hẹn, bind account/session riêng nhân viên; kiểm lại phiên và linked customer sở hữu lịch lúc gửi/mở, riêng tư màn khóa; không campaign/quảng cáo/tin chat. Không route conversation/message/channel app; chỉ gọi/mở Zalo cơ sở đã công bố.

**5. Lỗi/audit và clinical.** Giữ `PORTAL_DISABLED` (403 staff), `PORTAL_UNAVAILABLE` (404), `PORTAL_SESSION_INVALID` (401), `CONSENT_REQUIRED` (403), `PACKAGE_IN_USE`, `PACKAGE_EXHAUSTED`, `TOO_MANY_PENDING`, `SLOT_TAKEN`, `HOLD_EXPIRED`, `PROPOSAL_EXPIRED`, `VERSION_CONFLICT` (409); lỗi auth/proof thống nhất, tên mã chi tiết chốt khi triển khai, không tiết lộ CRM. Audit cùng transaction qua outbox, append-only: `portal.settings_changed` (target tenant|branch|service|package), `portal.code_issued` (actor user tại quầy), `portal.login|logout|sessions_revoked`, đăng ký/reset và tiêu/vô hiệu proof chỉ id/trạng thái; `customer.package_created|updated|cancelled|adjusted` (`created` thêm `catalogPackageId` chỉ là id khi tạo từ gói catalog, S25-07), `customer.package_auto_used`, `booking.package_catalog_changed` (mã trường, gói/dòng theo id), `booking.package_catalog_imported` (đếm theo kết quả), `billing.voucher_catalog_changed` (mã trường, voucher theo id), `customer.clinical_viewed`, `customer.consent_granted|withdrawn`, `customer.clinical_metrics_saved|visibility_changed`, `appointment.requested` actor customer. Actor auth trước khi có phiên dùng account id với loại đối tượng rõ; clinical actor customer id đã liên kết. Không SĐT/hash/mã/QR/token/nội dung nhạy cảm. Clinical internal không trả; mặc định hiển thị theo cài đặt của Chủ sở hữu (A3); mỗi lần xem audit, ảnh ký 300 giây, no-store/SW không cache. Liên kết không thay thế hai consent.

**6. Ca nghiệm thu tài liệu (yêu cầu tương lai, không phải test đã chạy).** Đúng quyền/scope → OK; thiếu quyền staff → 403; khác cơ sở/khách → 404; khác tenant bị ẩn; session/proof thu hồi hoặc đã dùng bị từ chối; SĐT đã có hồ sơ thì tự liên kết; SĐT không hợp lệ bị từ chối; thiếu đồng ý thì không clinical. Chưa có executable portal tests; S11–S13 phải kiểm các ca này cùng audience push, dual consent/audit và secret lifecycle.

### 7.13 Nhiều cơ sở (thiết kế S15-01, ADR 0003; §2 và §3.7 đổi cùng code ở S15-03, S15-06)

Bảng dưới là **đích**; tới khi task ở cột Đổi ở merge, §2 vẫn hiệu lực. Ô in đậm khác §2.

| Quyền | Chủ sở hữu | Quản lý | Bác sỹ | Sale | KTV | Đổi ở | Nghĩa sau S15 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `chat.view`, `chat.send` | all | branch | all | assigned | assigned | S15-04 | `branch` = hội thoại của Zalo trong danh sách cơ sở (M4) |
| `chat.assign` | all | branch | — | — | — | S15-04 | như trên |
| `chat.queue` | all | branch | — | branch | — | S15-04 | Sale mọi cơ sở dùng chung Zalo thấy hàng chờ (M4, M5) |
| `chat.recalled.view` | all | branch | — | — | — | S15-04 | như `chat.view` |
| `channel.connect` | all | **branch** | — | — | — | S15-03 (đã áp dụng) | chỉ role hệ thống, phạm vi hợp lệ `branch`, `all`; danh sách/mặc định chỉ `all` (M9) |
| `channel.view` | all | branch | — | — | — | S15-03 | tài khoản trong danh sách cơ sở (M4) |
| `customer.view` | all | **all** | all | assigned | assigned | S15-06 (đã áp dụng, 0095) | `branch` (custom role) theo M6 |
| `customer.edit` | all | **all** | — | assigned | — | S15-06 (đã áp dụng, 0095) | như trên |
| `customer.clinical.view` | all | **all** | all | — | assigned | S15-06 (đã áp dụng, 0095) | vẫn cần đồng ý + audit mỗi lần xem |
| `customer.clinical.note` | all | **all** | all | — | assigned | S15-06 (đã áp dụng, 0095) | như trên |
| `customer.phone.full` | all | **all** | — | — | — | S15-06 (đã áp dụng, 0095) | SĐT đầy đủ, vẫn audit theo quy tắc hiện có |
| `customer.portal_invite`, `customer.package` | all | **all** | — | assigned | — | S15-06 (đã áp dụng, 0095) | diễn giải A12 |
| `customer.import` | all | — | — | — | — | S15-06 (đã áp dụng, 0095) | `branch` không hiệu lực (Q3) |
| `customer.export` | all | — | — | — | — | S15-06 | `branch` lọc dòng theo M6 |
| `portal.settings` | all | branch | — | — | — | không đổi | A12 giữ `branch` |
| `appointment.view`, `appointment.create`, `appointment.approve` | như §2 | như §2 | như §2 | như §2 | như §2 | không đổi | `branch` = nơi diễn ra lịch (M7) |
| `campaign.create`, `campaign.approve` | all | branch | — | — | — | S15-08 | cơ sở sở hữu campaign; Zalo chọn trong danh sách (M11) |
| `report.view` | all | branch | own | own | own | S15-04, S15-06 | nơi diễn ra lịch; phản hồi chat theo Zalo (M8) |

Quyền khác không đổi so với §2.

**Tài nguyên thuộc cơ sở B (phạm vi `branch`).** `assigned`, `own` và `all` không đổi; mỗi định nghĩa có một nguồn, mọi endpoint, danh sách, bộ đếm, realtime, push dùng chung.

| Tài nguyên | Thuộc cơ sở B khi | Nguồn | Task |
| --- | --- | --- | --- |
| Hội thoại | tài khoản Zalo của hội thoại có dòng `channel_account_branches(channel_account_id, B)`; không đọc `conversations.branch_id` (M4) | `apps/api/src/modules/chat/conversation-scope.ts` (`CONVERSATION_VIEW`, `CONVERSATION_QUEUE`, `queueCovers` nhận tập cơ sở của tài khoản) | S15-04 |
| Tài khoản Zalo | có dòng `channel_account_branches(id, B)` (M4) | `CHANNEL_ACCOUNT_RESOURCE` (`apps/api/src/modules/channel/channel-health.repository.ts`) | S15-04 |
| Khách | có lịch hẹn bất kỳ trạng thái tại B, hoặc hội thoại 1-1 trên tài khoản thuộc danh sách của B; xét theo `merged_into_id`; không đọc `primary_branch_id` (M6) | `apps/api/src/modules/customer/customer-scope.ts` (`customerInBranches`; đã áp dụng S15-06: danh sách, chi tiết, gộp, xuất, lịch hẹn) | S15-06 (đã áp dụng) |
| Lịch hẹn | `appointments.branch_id` = B (nơi diễn ra, không đổi); tạo lịch cần `customer.view` phủ khách và `appointment.create` phủ cơ sở của lịch (M7) | `apps/api/src/modules/booking/appointment.repository.ts` (nhánh cơ sở chính thay bằng `customerInBranches`); tạo lịch: `appointmentCreateCustomerScope` (`customer-scope.ts`) | S15-06 (đã áp dụng) |
| Campaign | `campaigns.branch_id` = B (cơ sở sở hữu); Zalo chọn thuộc danh sách của một cơ sở trong phạm vi `campaign.create`; đối tượng = khách trong phạm vi `customer.view` của người tạo (M11) | `campaign_channel_accounts` (`erd.md` mục 19) | S15-08 |
| Báo cáo | số liệu lịch theo `appointments.branch_id`; khách của B trong kỳ = khách có lịch không ở trạng thái Từ chối/Đã hủy tại B; phản hồi chat nhóm theo tài khoản Zalo, lọc B = tài khoản trong danh sách của B, dòng tổng đếm mỗi hội thoại một lần (M8) | báo cáo theo `report.view` | S15-04, S15-06 |

- `assigned` giữ nghĩa cũ (M4) cho tới khi chủ dự án trả lời câu hỏi A14/M4 của S15-04 (OWNER-REPORT).

**Người nhận realtime, push, thông báo, SLA** (M5):

- Cùng hàm phạm vi của bảng trên, tính lúc gửi (kiểm lại lúc gửi và lúc mở thông báo, §8); danh sách Zalo không cache.
- Realtime và push tin mới: người có `chat.view` phủ hội thoại (`branch` theo danh sách Zalo của tài khoản, `assigned` theo người phụ trách, `all`).
- Push `queue`: người có `chat.queue` (hoặc `chat.view` `branch`/`all`) phủ ít nhất một cơ sở trong danh sách của tài khoản.
- SLA: người có `chat.assign` phủ ít nhất một cơ sở trong danh sách (hoặc `all`).
- Hội thoại trên Zalo dùng chung không thuộc riêng cơ sở nào (Q-27 (1), A8); gỡ cơ sở khỏi danh sách thì người chỉ phủ cơ sở đó thôi nhận từ lần gửi kế tiếp.

**Kết nối và danh sách Zalo** (M9). `channel.connect` phạm vi hợp lệ `branch`, `all`; cờ "chỉ role hệ thống" thay `ownerOnly`. Thứ tự lỗi theo §5: thiếu quyền chức năng → 403, cơ sở hoặc tài khoản ngoài phạm vi → 404, rồi mới đến quy tắc dưới.

| Thao tác | Chủ sở hữu | Quản lý | Lỗi |
| --- | --- | --- | --- |
| Kết nối tài khoản mới | được | được khi phạm vi phủ cơ sở tạo | cơ sở ngoài phạm vi → 404 |
| Quét lại QR | được | được khi phạm vi phủ ít nhất một cơ sở trong danh sách | không phủ cơ sở nào → 404 |
| Gỡ tài khoản chỉ thuộc một cơ sở | được | được khi cơ sở đó trong phạm vi | ngoài phạm vi → 404 |
| Gỡ tài khoản dùng chung (≥ 2 cơ sở) | được | không | Quản lý → 403 `PERMISSION_DENIED` |
| Sửa danh sách Zalo của cơ sở, đổi Zalo mặc định | được (`channel.connect` `all`) | không | Quản lý → 403 |
| Bỏ cơ sở cuối cùng của tài khoản `active` | từ chối | từ chối | 409 `CHANNEL_ACCOUNT_NEEDS_BRANCH` |
| Đặt mặc định là tài khoản không `active` hoặc không có trong danh sách của cơ sở đó | từ chối | từ chối | 422 |

Sửa danh sách ghi audit `channel_account.branches_changed` (chỉ id, cờ mặc định) cùng transaction; kết nối, quét lại, gỡ vẫn audit như hiện có.

- **Tin mẫu** (M12): hội thoại hiện tin mẫu toàn spa + tin mẫu của các cơ sở trong danh sách tài khoản mà `chat.send` của người dùng phủ (`all`: mọi cơ sở trong danh sách). Người gửi chỉ có `assigned`/`own` hoặc gửi từ hàng chờ: thêm tin mẫu của cơ sở trong danh sách mà người đó có role (role toàn chuỗi: mọi cơ sở) hoặc `queueReach` phủ (S15-04c, cook tự chọn, chờ chủ dự án xác nhận). Quản lý tin mẫu cơ sở giữ §7.1 mục 2f.
- **Xung đột định danh** (M16): xem cần `customer.edit` phủ cả hai hồ sơ (thiếu quyền → 403, không phủ → 404); không DTO nào trả `globalId`; giải quyết qua màn gộp hiện có khi có SĐT trùng.
- **Chống leo thang**: `channel.connect` không cấp được cho custom role (cờ "chỉ role hệ thống", §6); grant A12 chỉ áp cho role hệ thống (migration grant cho tenant cũ, `provision_tenant` cho tenant mới), custom role không tự nhận; xóa cache quyền sau migration grant; danh sách Zalo của cơ sở không nằm trong cache quyền, đọc mỗi request.

**Lệch brief §5** (ADR 0003 mục "Lệch brief"):

| Hàng brief §5 | Câu cũ | Thay bằng |
| --- | --- | --- |
| Xem / nhắn tin khách | Quản lý: "Cơ sở được gán" | khách `all` (A7, A12); chat theo danh sách Zalo của cơ sở (A8, A14, A15) |
| Kết nối / gỡ tài khoản Zalo | Quản lý: "Không (chỉ Chủ sở hữu)" | Quản lý kết nối/quét lại trong phạm vi; gỡ tài khoản dùng chung, sửa danh sách và mặc định chỉ Chủ sở hữu (Q-27 (3)) |

Brief không sửa.

### 7.14 Đơn dịch vụ và thu chi của khách (thiết kế S19, [T1–T5](decisions/2026-12-16-customer-orders-payments.md), đồng bộ 16/12/2026)

Nguồn: [T1–T5](decisions/2026-12-16-customer-orders-payments.md) (chủ dự án chốt 16/12/2026); `erd.md` §20 (quyết định 91–94). S19-01 đã thêm hai quyền vào §2, §3.7, danh mục và template, grant cho tenant cũ qua migration 0106; route đơn (tạo/hủy/danh sách) có từ S19-03; route thu/đảo có từ S19-04; hai route báo cáo doanh thu và công nợ có từ S19-05; route danh sách thu và `GET …/billing` (chỉ tổng công nợ: đã đặt, đã thu, còn nợ, khách dư) có từ S20-01a.

**1. Quyền mới (S19-01, R3).**

| Quyền | Phạm vi | Chủ sở hữu | Quản lý | Bác sỹ | Sale | KTV | Ghi chú |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `customer.order` | `assigned`, `branch`, `all` | `all` | `all` | — | `assigned` | — | tạo/hủy đơn dịch vụ/gói của khách |
| `customer.payment` | `assigned`, `branch`, `all` | `all` | `all` | — | `assigned` | — | ghi thu/đảo thu tại quầy |
| `customer.refund` | `branch`, `all` | `all` | `all` | — | — | — | hủy voucher / đóng số dư cấp (S32-07), quy đổi buổi (S33-01), trả hàng và dịch vụ lẻ (S33-03); quyền nhạy cảm |

Xem đơn/thu/nợ trong hồ sơ theo `customer.view`; báo cáo doanh thu/công nợ theo `report.view` phủ cơ sở. Đơn/thu không theo cờ portal (đường CRM thường, không cần gói có `customer_app`).

**2. Thứ tự kiểm (route nhân viên).** Thiếu quyền chức năng → 403; khách ngoài phạm vi/tenant khác → 404 cùng thân lỗi.

| Route (nhân viên) | Quyền | Phạm vi / ghi chú |
| --- | --- | --- |
| `GET /api/customers/:id/orders`, `GET /api/customers/:id/orders/:oid/returns` (S33-05), `GET /api/customers/:id/payments`, `GET /api/customers/:id/billing` (đơn + lịch sử đổi trả + thu + công nợ tính từ sổ) | `customer.view` | phủ khách; `…/returns`: đơn phải thuộc khách (404), lý do che SĐT |
| `POST /api/customers/:id/orders` (body: `branchId`, `items` 1–20 × `{kind, serviceId?, customerPackageId?, productId?, quantity?, unitPriceVnd}`), `POST …/orders/:oid/cancel` | `customer.order` | phủ khách; đơn bất biến sau tạo, hủy cần lý do (409 `ORDER_NOT_EDITABLE`); đơn có dòng đã trả hàng hoặc buổi đã quy đổi chưa hoàn tác: 409 `ORDER_NOT_EDITABLE` (Q-106); dòng `package` phải thuộc đúng khách (422 `ORDER_CUSTOMER_MISMATCH`); dịch vụ/cơ sở không khả dụng: 422 `ORDER_SERVICE_UNAVAILABLE`/`BRANCH_UNAVAILABLE`; dòng `product` cần thêm `inventory.view`/`inventory.manage` phủ `branchId` đơn (thiếu 403; không phủ 404) và gói có kho (403 `INVENTORY_DISABLED`); sản phẩm không `retail`/đã lưu trữ/không có/tenant khác: 422 `ORDER_PRODUCT_UNAVAILABLE` |
| `POST /api/customers/:id/orders/:oid/returns` (header `Idempotency-Key` bắt buộc; body: `reason`, `lines` 1–40 × `{orderItemId, quantity, valueVnd, handling?}`; `valueVnd` là tổng của dòng; S33-03) | `customer.refund`; dòng `restock` cần thêm `inventory.view`/`inventory.manage` | phủ khách và cơ sở của đơn; dòng `restock`: thiếu quyền kho 403, quyền kho không phủ cơ sở của đơn 404 (`discard` và dịch vụ không cần quyền kho; không kiểm gói có kho, như hủy đơn); đơn đã hủy 409 `ORDER_NOT_EDITABLE`, chưa trả đủ 409 `ORDER_RETURN_UNPAID`, quá số đã mua 409 `RETURN_QUANTITY_EXCEEDED`, khóa dùng cho yêu cầu khác 409 `IDEMPOTENCY_KEY_REUSED`; dòng sai: 422 `RETURN_ITEM_NOT_FOUND`/`RETURN_ITEM_NOT_RETURNABLE`/`RETURN_HANDLING_INVALID`; phát lại cùng khóa → 200, không ghi gì |
| `POST /api/customers/:id/packages/:pid/convert` (body: `branchId`, `itemId`, `sessions` 1–100, `valuePerSessionVnd` ≥ 0, `reason`, `version`; S33-01) | `customer.refund` | phủ khách, cơ sở của gói và cơ sở của khoản cấp (`branchId`), ngoài phạm vi 404; gói cước có `customer_app` (403 `PORTAL_DISABLED`); chỉ đổi gói thuộc đơn `active` đã trả đủ, kể cả khi giá 0 (409 `PACKAGE_ORDER_UNPAID`, Q-106); 409 `VERSION_CONFLICT`/`PACKAGE_NOT_ACTIVE`/`PACKAGE_NOT_CONVERTIBLE` (gói theo thời gian)/`PACKAGE_SESSIONS_INSUFFICIENT` (trừ cả buổi giữ cho lịch hẹn đang mở đã chọn dòng này và buổi còn nợ lịch đã hoàn thành); cơ sở lưu trữ 422 `BRANCH_UNAVAILABLE`; giá 0 không tạo khoản cấp; số dư cấp không hoàn tiền mặt |
| `POST /api/customers/:id/packages/:pid/conversions/:uid/reverse` (body: `reason`; S33-01) | `customer.refund` | phủ khách, cơ sở của gói và cơ sở của khoản cấp, ngoài phạm vi 404; gói cước có `customer_app`; hoàn tác đúng một lần, trả lại đủ số buổi và đóng khoản cấp `voided`; đã tiêu 409 `PACKAGE_CONVERSION_BALANCE_USED`; 409 `PACKAGE_NOT_ACTIVE`/`PACKAGE_USAGE_NOT_REVERSIBLE`/`PACKAGE_USAGE_ALREADY_REVERSED`; phải hoàn tác xong mới hủy đơn được (Q-106); đảo khoản thu của đơn thì được ngay nếu sau khi đảo đơn vẫn trả đủ (Q-107) |
| `POST /api/customers/:id/payments` (body: `orderId?` null = trả chung, `amountVnd` > 0, `method`, `branchId`), `POST …/payments/:pid/reverse` | `customer.payment` | phủ khách; đảo đúng một lần có lý do (409 `PAYMENT_ALREADY_REVERSED`); đảo khoản thu của đơn có dòng đã trả hàng hoặc buổi đã quy đổi chưa hoàn tác mà làm đơn thiếu tiền: 409 `PAYMENT_NOT_REVERSIBLE` (Q-107); thu gắn đơn kiểm cùng khách qua FK tổng hợp |
| `POST /api/customers/:id/balance-adjustments` (body: `branchId`, `amountVnd` > 0, `reason`), `POST …/balance-adjustments/:gid/void` (body: `reason`; S33-04) | `customer.refund` | phủ khách và cơ sở ghi (`branchId`), hủy thì phủ cơ sở của khoản cấp; ngoài phạm vi 404; cơ sở lưu trữ 422 `BRANCH_UNAVAILABLE`; khoản cộng không có hạn, không phải tiền thu; hủy đúng một lần và chỉ khi chưa tiêu: 409 `GRANT_IN_USE`/`GRANT_ALREADY_CLOSED`, khoản cấp nguồn khác 409 `GRANT_NOT_ADJUSTMENT`; không trả lại lý do |
| `POST /api/customers/:id/package-sales` (body: `package` (cùng schema tạo gói, cho phép `catalogPackageId`, S25-07), `sale: {branchId, unitPriceVnd | discountVnd}` (đúng một trong hai), `payment?: {amountVnd, method}`; S20-03. Từ S31-01: có `catalogPackageId` thì gửi `unitPriceVnd`, dòng không có `priceVnd`; gói riêng (không `catalogPackageId`) tối đa 10 dòng, mọi dòng có `priceVnd`, gửi `discountVnd` ≤ tổng giá dòng, không gửi `referencePriceVnd`; giá đơn và giá tham khảo của gói = tổng giá dòng − `discountVnd`; sai các điều trên → 400) | `customer.package` + `customer.order` (+ `customer.payment` khi có `payment`), tất cả trong phạm vi `customer.view` | một transaction tạo gói + đơn (+ khoản thu); ba audit riêng (gói, đơn, thu); thiếu quyền nào → 403 và không tạo gì; gói/cơ sở không khả dụng: 422 `BRANCH_UNAVAILABLE`/`ORDER_PACKAGE_UNAVAILABLE`/`ORDER_PACKAGE_ALREADY_SOLD`. Giao diện chỉ hiện khối "Tạo đơn"/"Thu tiền ngay" khi có quyền tương ứng; server kiểm lại |
| `GET /api/reports/revenue`, `GET /api/reports/customer-debt` | `report.view` (công nợ thêm `customer.view`) | phủ cơ sở; công nợ = khách `customer.view` ∩ cơ sở `report.view` (chỉ `own` → rỗng); trường tổng không tên khách; danh sách nợ có tên (che số), không SĐT; `GET /api/reports/customer-debt` nhận `asOf` tùy chọn (nợ tại cuối ngày đó); lọc cơ sở theo thành viên hiện tại |
| `GET /api/reports/customer-balance` (S32-08b: số dư cấp đầu kỳ, phát hành, đã tiêu, hết hạn, đã hủy, còn lại) | `report.view` | phủ cơ sở (lọc `branchIds` chỉ thu hẹp); chỉ `own` → 200 toàn 0; đã tiêu quy theo cơ sở của đơn, còn lại theo cơ sở cấp; chỉ tổng theo cơ sở, không tên khách |
| `GET /api/reports/returns-conversions` (S33-06b: đổi trả và quy đổi buổi trong kỳ) | `report.view` | phủ cơ sở (lọc `branchIds` chỉ thu hẹp); chỉ `own` → 200 toàn 0; trả hàng quy theo cơ sở của phiếu trả, quy đổi và hoàn theo cơ sở cấp số dư (giá 0 thì cơ sở của đơn đã bán gói); chỉ tổng theo cơ sở, không tên khách |

**3. Audit.** Outbox cùng transaction, append-only: `customer.order_created|cancelled` (id, số dòng, tổng tính từ sổ), `customer.payment_recorded|payment_reversed` (id, `amountVnd`, `method`, `orderId` nullable; không SĐT/tên). Trả hàng (S33-03): `customer.order_returned` (đối tượng là đơn; `customerId`, `branchId`, `totalValueVnd`, `stockDocumentId` khi có nhập kho lại, `lines` gồm `orderItemId`, `quantity`, `valueVnd`, `handling`, `grantId`; không lý do, tên hay giá vốn), kèm một `customer.balance_granted` cho mỗi khoản cấp và `inventory.document_posted` (`kind = sale_return`) khi có phiếu kho. Quy đổi buổi (S33-01): `customer.package_converted` (đối tượng là gói; `customerId`, `branchId`, `itemId`, `usageId`, `sessions`, `valuePerSessionVnd`, `amountVnd`, `grantId` nullable) và `customer.package_conversion_reversed` (`customerId`, `itemId`, `usageId`, `reversesUsageId`, `sessions`, `grantId` nullable); không lý do, tên gói hay SĐT; kèm `customer.balance_granted`/`balance_grant_closed` khi có khoản cấp. Công nợ/doanh thu **không có cột ghi tay** (T3, T4): nợ = đơn `active` − net thu; doanh thu kỳ = thu − đảo.

**4. Số dư cấp ([V1–V4, V12](decisions/2026-12-23-balance-voucher-walkin.md), S32-01).** Migration 0130 thêm hai kind `grant`, `grant_close` vào sổ thu; hai route điều chỉnh số dư có lý do và hủy khoản điều chỉnh có từ S33-04 (mục 2). `GET …/billing` trả `voucherName` cho khoản cấp từ voucher (S32-06: tên chụp ở dòng đơn lúc bán, che SĐT; khoản cấp nguồn khác là `null`). Khoản cấp hết hạn do job đóng, audit actor `system` (writer ở S32-07). Quyền `customer.refund` thuộc V12, đã có từ S32-07 (0135).

### 7.15 Gọi thoại trong app (S36)

Nguồn: [đặc tả](in-app-calling-spec.md), Q-108, Q-110, Q-112; bảng `calls` ở `erd.md` §21. Route có từ S36-02. Mỗi cuộc gọi thuộc đúng một cơ sở; `call.answer` chỉ có phạm vi `branch` hoặc `all`.

**1. Route và quyền.** Thiếu quyền chức năng → 403 `PERMISSION_DENIED`; cuộc của cơ sở khác, tenant khác hay khách khác → 404 `NOT_FOUND` cùng thân lỗi; `:id` không phải UUID → 400. Quyền của nhân viên được đọc lại từ DB ở mỗi yêu cầu.

| Route | Quyền | Phạm vi / ghi chú |
| --- | --- | --- |
| `GET /api/calls` | `call.answer` | `calls`: cuộc khách gọi đang đổ chuông ở cơ sở được phủ, chỉ khi người gọi API đang trực và không bận, và cuộc đang mở của chính họ; `onDutyUntil`: giờ hết trực của chính họ (`null` khi không trực); `waiting`: số khách đang chờ ở cơ sở được phủ; `callbacks`: cuộc hẹn gọi lại còn chờ ở cơ sở được phủ, cũ nhất trước, tối đa 50; `enabled`: server đã cấu hình gọi thoại chưa. Route chỉ đọc |
| `PUT /api/calls/duty` (body: `onDuty`) | `call.answer` | bật hoặc tắt trực của **chính người gọi API**, không nhận id người khác (400); trả `onDutyUntil`, bật lại thì tính lại 12 giờ; hàng đợi chuyển ngay; bật cần đã cấu hình gọi thoại (503), tắt thì luôn được |
| `POST /api/calls` (body: `conversationId`) | `call.answer` + `chat.send` | hội thoại 1-1 trong phạm vi `chat.send`; hội thoại nhóm hoặc không có cơ sở nào được phủ → 404; khách chưa có tài khoản app hoặc app khách đang tắt → 409 `CALL_CUSTOMER_UNREACHABLE`; người gọi đang ở cuộc khác → 409 `CALL_STAFF_BUSY`; khách đang có cuộc mở → 409 `CALL_BUSY`; cuộc vừa tạo đã đóng trước khi lấy xong thông tin kết nối → 409 `CALL_NOT_RINGING`, không cấp token |
| `POST /api/calls/:id/accept` | `call.answer` | cuộc khách gọi đang đổ chuông, người đầu tiên thắng, người sau 409 `CALL_NOT_RINGING`; người đang ở cuộc khác → 409 `CALL_STAFF_BUSY`; gọi lại trên cuộc đang nghe của chính mình thì nhận token mới; cuộc đã đóng không bao giờ cấp token |
| `POST /api/calls/:id/callback` | `call.answer` (không cần `chat.send`) | gọi lại khách của một cuộc hẹn còn chờ, tại cơ sở của cuộc hẹn; cuộc hẹn đã xử lý hoặc ngoài phạm vi → 404; 409 như `POST /api/calls`; cuộc hẹn vẫn còn chờ tới khi khách nghe máy |
| `POST /api/calls/:id/callback/done` | `call.answer` | đánh dấu đã xử lý cuộc hẹn gọi lại, lưu người xử lý; không phải cuộc hẹn gọi lại → 404; gọi lại không đổi gì |
| `POST /api/calls/:id/end` | `call.answer` | chỉ người đã nghe hoặc đã gọi cuộc đó, người khác → 404; gọi lại không đổi gì |
| `GET /api/portal/me/calls/current`, `GET /api/portal/me/calls/:id` | phiên khách | chỉ cuộc của chính khách, kể cả cuộc nằm ở hồ sơ đã gộp vào khách |
| `POST /api/portal/me/calls` (body: `branchId`) | phiên khách | cơ sở đang hoạt động của tenant, không thì 404; mọi cuộc khách còn để mở (kể cả ở hồ sơ đã gộp vào khách) bị đóng trước; quá 5 cuộc trong 5 phút → 429 `CALL_RATE_LIMITED`; cuộc trả về có thể đang chờ (`waiting`), hoặc là `callback` không kèm token khi cơ sở đã có 10 khách chờ; cuộc vừa tạo đã đóng trước khi lấy xong thông tin kết nối → 409 `CALL_NOT_RINGING`, không cấp token |
| `POST /api/portal/me/calls/:id/accept`, `POST /api/portal/me/calls/:id/end` | phiên khách | nghe cuộc spa gọi tới hoặc lấy token mới cho cuộc đang nghe (409 `CALL_NOT_RINGING` khi không còn đổ chuông); hủy, từ chối hoặc tắt máy, gọi lại không đổi gì |

Route của khách chỉ nhận cookie phiên khách: không có phiên → 401 `PORTAL_SESSION_INVALID`, app khách đang tắt → 404 `PORTAL_UNAVAILABLE`. Tenant lấy từ Host, khách lấy từ phiên, không bao giờ từ body. Chưa cấu hình gọi thoại, hoặc không lấy được thông tin TURN → 503 `CALL_UNAVAILABLE`, kiểm sau 404; chưa cấu hình thì không tạo cuộc.

**2. Cơ sở của cuộc spa gọi đi.** Chọn trong danh sách cơ sở đang hoạt động của tài khoản Zalo của hội thoại, chỉ những cơ sở mà `call.answer` của người gọi phủ; ưu tiên cơ sở tạo hội thoại. Cuộc khách gọi đến thuộc cơ sở khách đã chọn (Q-112).

**3. Nhân viên thấy gì của khách.** Tên khách (ưu tiên tên gợi nhớ) luôn che SĐT. `customerId` và mã khách chỉ có khi khách nằm trong phạm vi `customer.view` của người xem, ngoài ra là `null`; mã cũng là `null` khi khách có tên gợi nhớ. Không có trường SĐT. Khách không thấy nhân viên nào đang nghe; token phòng chỉ ghi bên tham gia (`staff` hoặc `customer`), không có id người dùng hay id khách.

**4. Realtime.** `call.changed` chỉ mang `callId` và `status` (trạng thái hiện tại của dòng lúc gửi), chỉ tới người có `call.answer` phủ cơ sở của cuộc gọi, kiểm lại quyền lúc gửi. Người không trực hoặc đang bận cũng nhận sự kiện này: nó chỉ báo đọc lại `GET /api/calls`, danh sách đó mới quyết định ai được đổ chuông. Khách không có socket, app khách hỏi lại qua REST.

**5. Audit.** Cuộc gọi không ghi `audit_logs`: bảng `calls` đã lưu người nghe hoặc người gọi, trạng thái và các mốc giờ; không ghi âm.

## 8. Bốn ca test bắt buộc

Mỗi repository/endpoint mới có test:
1. User có quyền, bản ghi trong phạm vi → thành công.
2. User thiếu quyền chức năng → **403**.
3. User có quyền nhưng bản ghi ngoài phạm vi (cơ sở khác, khách không được chỉ định) → **404**.
4. Bản ghi của tenant khác → **không thấy** (404 / không có trong danh sách).

Với sự kiện realtime/push: user không có quyền xem đối tượng không nhận sự kiện. Áp dụng đủ bốn ca cho mọi route mới và mọi repository (bao gồm ca/nghỉ/đổi ca/báo cáo/Tổng quan), bộ đếm, realtime và push; kiểm tra lại quyền ở thời điểm gửi và lúc mở thông báo.

## 9. Câu hỏi mở về phân quyền

Thêm câu hỏi dạng `P-NN` khi phát sinh; cook không tự trả lời thay chủ dự án.

| ID | Câu hỏi | Lựa chọn | Đề xuất | Cần trước | Trạng thái |
| --- | --- | --- | --- | --- | --- |
| P-01 | Tenant có được **sửa** 4 role hệ thống Quản lý, Bác sỹ, Sale, KTV không (Chủ sở hữu chắc chắn không)? Brief §5 gọi là "template", tenant "nhân bản và chỉnh". | (a) chỉ đọc; muốn khác thì nhân bản thành custom role; (b) sửa được, có nút "khôi phục mặc định"; (c) sửa được chỉ phạm vi, không thêm/bớt quyền | (a): khớp chữ "template", nâng cấp template về sau không đụng chỉnh sửa của tenant, ma trận §2 luôn đúng với role hệ thống | S1-13 | Đã chốt (24/10): (a) |
| P-02 | Ai được **xem nhật ký thao tác** (audit log) trong tenant? Brief chỉ nói "ghi", danh mục quyền chưa có quyền xem. | (a) thêm quyền `audit.view` (Chủ sở hữu `all`; Quản lý mặc định tắt, bật được với `branch`); (b) chỉ Chủ sở hữu, gắn vào `tenant.settings`, không thêm quyền; (c) chưa làm màn xem ở Phase 1 | (a): tách quyền rõ, đúng mô hình `module.action` | S1-21 | Đã chốt (24/10): (a) quyền `audit.view` |
| P-03 | Sale (`chat.view` ở `assigned`) **không** thấy hội thoại chưa gán, nên không nhận được khách lạ (Q-20). Cách cho sale đang trực thấy **hàng chờ chung của cơ sở**, chỉ phần chưa có người phụ trách, mà không thấy khách đã gán người khác. | (a) thêm quyền riêng `chat.queue` (xem và nhận hàng chờ chưa phân công của cơ sở; phạm vi `branch`), bật mặc định cho Sale, tắt cho KTV; (b) nới `chat.view` của Sale lên `branch` (thấy mọi khách của cơ sở: lộ nhiều hơn cần thiết); (c) chỉ Quản lý thấy hàng chờ | (a): đúng nguyên tắc ít quyền nhất, không lộ khách đã gán | S2 (trước khi viết hộp chat) | Chốt kèm Q-20 (02/11): (a), cấp quyền vào danh mục khi làm S2; "đang trực" lấy từ ca làm/chấm công hiện có (`shift.*`), chi tiết ở S2; vào danh mục ở S2-02 (migration 0031) |
| P-04 | Quản lý được chọn Zalo nào cho campaign (A13 "mọi Zalo" chưa chốt riêng cho Quản lý)? | (rộng) mọi Zalo `active` của tenant; (hẹp) chỉ Zalo thuộc danh sách các cơ sở trong phạm vi `campaign.create` của mình | (hẹp) (ADR 0003 Q1; §7.13) | S15-08 | Cook tự chọn 11/12/2026, chờ chủ dự án xác nhận |
| P-05 | Zalo mặc định của cơ sở dùng cho tin tự động khi nào? | (rộng) cả khi khách chưa có `zalo_uid` trên tài khoản đó (tự tra SĐT để mở hội thoại mới); (hẹp) chỉ khi khách đã có `zalo_uid` trên tài khoản đó | (hẹp) (ADR 0003 Q2; M10) | S15-05 | Cook tự chọn 11/12/2026, chờ chủ dự án xác nhận |
| P-06 | `customer.import` ở phạm vi `branch` nghĩa là gì khi khách không còn cơ sở chính? | (rộng) `branch` vẫn nhập được; (hẹp) `branch` coi như không cấp (403), chỉ `all` được nhập | (hẹp) (ADR 0003 Q3; §7.13) | S15-06 | Cook tự chọn 11/12/2026, chờ chủ dự án xác nhận |
| P-07 | Báo cáo thời gian phản hồi nhóm và lọc theo gì khi một Zalo dùng chung nhiều cơ sở? | (rộng) nhóm theo cơ sở, hội thoại tính cho mọi cơ sở trong danh sách; (hẹp) nhóm theo tài khoản Zalo, lọc cơ sở = tài khoản trong danh sách của cơ sở, dòng tổng đếm mỗi hội thoại một lần | (hẹp) (ADR 0003 Q4; M8) | S15-04 | Cook tự chọn 11/12/2026, chờ chủ dự án xác nhận |

Câu hỏi phân quyền phát sinh khi lập kế hoạch S2 ghi ở `open-questions.md`: **Q-24** (ai xem bảng sức khỏe kết nối; đề xuất thêm `channel.view`), **Q-26** ("đang trực" trước khi có ca làm, cần trước S3). Quyền `chat.queue` (P-03 (a)) và `channel.view` (Q-24 (a)) đã vào danh mục ở S2-02.
