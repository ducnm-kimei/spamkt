# Đặc tả S18: vận hành linh hoạt — giờ đặt tuỳ ý, trùng lịch, segment chọn tay

Sprint: **S18**. Nguồn: yêu cầu chủ dự án ngày 15/12/2026; `docs/plan/tasks/S18.md`; ba dòng Q-84…Q-86 trong `docs/plan/open-questions.md`.

Trạng thái: **đề xuất mặc định, chưa xác nhận bởi chủ dự án**; Q-84, Q-85, Q-86 còn **Mở**. Tài liệu này chốt cách hiểu để S18-02…S18-07 code được ngay, **không** phải chủ dự án đã trả lời.

## 0. Phạm vi và nguyên tắc

- PR S18-01a (file này + 3 dòng Q-84…Q-86) là **docs only**: không code, không route, không migration, không `make`/Docker. Hai PR sau của S18-01 (b, c) bổ sung bản đồ file và đối chiếu tham chiếu.
- Nghiệp vụ, quyền, phạm vi quyền, trạng thái lịch, khoảng giá trị cấu hình và bất biến trong `CLAUDE.md` **không đổi** bởi tài liệu này; mọi mặc định dưới đây là phương án an toàn để code tiếp và chủ dự án đổi được.
- Chuẩn hình ảnh: bộ `docs/design/hallmark-proposal/` **không nằm trong git của repo này** (không track), không được copy vào repo, không link trong tài liệu/task/PR; chỉ là tham chiếu hình ảnh khi review giao diện.
- Đổi một mặc định sau khi task tương ứng đã bắt đầu nghĩa là làm lại phạm vi: Q-84 → S18-02, Q-85 → S18-03…S18-05, Q-86 → S18-06…S18-07.
- Mọi `path:line` dưới đây là trạng thái `dev` ngày 15/12/2026; S18-0x phải `git grep` lại trước khi sửa vì số dòng trôi.
- **Ngoài phạm vi:** code sản phẩm, migration, route, wireframe (S18-01c), bản đồ file + đối chiếu tham chiếu (S18-01b), và việc tự trả lời Q-84…Q-86 thay chủ dự án.

## 1. Quyết định mặc định

| Mã | Mặc định | Mục |
| --- | --- | --- |
| D1 | Q-84 → **(b)**: public luôn chống trùng; chỉ nhân viên override sau khi tenant bật policy và xác nhận. | §3 |
| D2 | Q-85 → **(a)**: `tenants.settings.booking.startMode` nhận `step` hoặc `exact`, thiếu = `step`. | §2 |
| D3 | Q-86 → **(a)**: filter v2 có `includeCustomerIds` / `excludeCustomerIds`, 200 id mỗi danh sách, giới hạn JSON 32 KB (32768 byte). | §4 |
| D4 | `conds` rỗng + include khác rỗng nghĩa là **chỉ những khách được liệt kê** (không rơi về "cả tenant"); v2 mang cờ tường minh, tên tạm `onlyIncluded`. S18-06 chốt tên và viết bảng test 4 tổ hợp rỗng/khác rỗng cho SQL, preview, dispatch. | §4 |
| D5 | Khách `source = 'zalo_sync'` **không** được đưa vào include (bất biến 6: chỉ nhắn khách có trong CRM); nếu lọt vào danh sách thì `base_guards` loại và preview đếm là "bị loại", không 422 cả request. | §4 |
| D6 | Story mới: `US-BKG-22` (override trùng lịch) và `US-CMP-31` (khách chọn tay trong segment). `US-BKG-20`, `US-BKG-21` đã có ở `docs/plan/user-stories/BKG-booking.md`, không tạo lại. | §8 |
| D7 | Đổi tên `preventOverlap` (boolean, tên trong `docs/plan/tasks/S18.md`) thành enum `booking.overlapPolicy` để chừa chế độ thứ ba; S18-02 đổi lại thành boolean nếu chủ dự án muốn. | §3 |
| D8 | Thư mục Hallmark không có trong git, không bao giờ được link; ảnh đối chiếu do `make ui-shots` sinh ra, không vào git. | §0 |

## 2. Giờ cụ thể (Q-85 mặc định (a))

**Setting.** `tenants.settings.booking.startMode: 'step' | 'exact'`, thiếu thì hiểu là `step`.

- Đọc/ghi qua GET/PATCH `/tenant/booking`: GET cần quyền `booking.settings`, PATCH cần scope `all` (`apps/api/src/modules/booking/tenant-booking.service.ts:17-36`).
- PATCH ghi audit `settingKeys` thêm mã `booking_start_mode` (chỉ mã khoá, không giá trị — bất biến 8).
- Lưu trong JSONB `tenants.settings`, **không** bảng mới: schema patch mở rộng ở `packages/shared/src/booking-templates.ts:129-145`, giá trị hiệu lực đọc ở `packages/shared/src/booking-templates.ts:153`.
- `slotStepMinutes` vẫn là cấu hình **theo cơ sở**, không phụ thuộc `startMode` (`apps/api/src/modules/booking/availability.repository.ts:95`, mặc định 15).

**Luật `exact`.** Mọi phút tròn (giây = 0) đi qua đúng các luật `buildSlot` đang có: giờ mở cửa, ngày đóng, lead time, tối đa `maxAdvanceDays`, thời lượng + dọn phòng, ca (`useShifts`), người làm theo ca, sức chứa tài nguyên, kỹ năng/`requiresDoctor`. Không thêm luật, không bớt luật; chữ ký `evaluateSlot` giữ nguyên.

**Hàm thuần mới** trong `packages/shared`:

```ts
export function isStartAllowed(
  startMode: 'step' | 'exact',
  slotStepMinutes: number,
  startsAt: number,
  timeZone: string,
): boolean;
// step: phút-trong-ngày theo giờ địa phương chia hết cho slotStepMinutes
// exact: giây = 0 (phút tròn); mọi mốc khác false
```

**Cổng server.** Gọi `isStartAllowed` **trước** `evaluateSlot` ở ba đường: giữ chỗ công khai, nhân viên tạo lịch, xác nhận đề xuất giờ. Mốc lệch lưới ở chế độ `step` trả lỗi mới `START_NOT_ON_STEP` (422), tách khỏi `SLOT_TAKEN` / `SLOT_UNAVAILABLE` để UI hiện đúng thông báo.

- Hôm nay engine không kiểm lưới bước: `evaluateSlot` nhận mốc bất kỳ (`packages/shared/src/booking-availability.ts:242-253`), chỉ hàm sinh danh sách slot mới lặp theo bước (`packages/shared/src/booking-availability.ts:229`). Vì vậy client gọi thẳng hold với 9:17 hiện đã lọt; cổng mới là **thay đổi hành vi có chủ đích**.
- S18-03 phải `git grep "evaluateSlot("` rồi thêm cổng cho **mọi** caller (hiện có: `apps/api/src/modules/booking/hold.service.ts:116`, `apps/api/src/modules/booking/hold.service.ts:251`, `apps/api/src/modules/booking/hold.service.ts:344`, `apps/api/src/modules/booking/appointment-write.repository.ts:89`, `apps/api/src/modules/booking/appointment-proposal-confirm.repository.ts:63`, `apps/api/src/modules/booking/availability.service.ts:73`) và thêm một test hồi quy: `step` + 9:17 → `START_NOT_ON_STEP`, `exact` + 9:17 trong giờ mở cửa → tạo được.
- Không đổi `computeAvailableSlots`: danh sách gợi ý vẫn sinh theo bước.

**Mã lỗi.**

| Tình huống | Mã | HTTP |
| --- | --- | --- |
| Mốc lệch lưới bước ở chế độ `step` | `START_NOT_ON_STEP` (mới) | 422 |
| Mốc rơi vào lịch/tài nguyên đã có | `SLOT_TAKEN` | 409 |
| Mốc sai luật khác (ngoài giờ, lead time, ngày đóng…) | `SLOT_UNAVAILABLE` | 409 |

`SLOT_TAKEN` đang trả 409 ở `apps/api/src/modules/booking/appointment-write.repository.ts:91`; `SLOT_UNAVAILABLE` đang trả 409 ở `apps/api/src/modules/booking/hold.service.ts:117`.

**Test bắt buộc.** S18-03: `isStartAllowed` (bảng thuần, không DB) + hồi quy cổng ở cả 6 caller. S18-04/-05: UI gửi đúng giờ nhập tay và hiện đúng `START_NOT_ON_STEP`; giờ gợi ý theo bước vẫn hoạt động ở cả hai chế độ.

**API/UI.** Response slots thêm `startMode` + `slotStepMinutes`; **không** liệt kê 1.440 mốc bắt đầu. Ở chế độ `exact`, form công khai và form nhân viên thêm ô `time` cạnh danh sách gợi ý; giờ nhập tay vẫn phải qua cổng trên rồi mới tới `evaluateSlot`.

## 3. Trùng lịch (Q-84 mặc định (b))

**Setting.** `tenants.settings.booking.overlapPolicy: 'block' | 'staff_override'`, thiếu = `block` (= hành vi hôm nay). PATCH `/tenant/booking` với scope `all`; audit `settingKeys` thêm mã `booking_overlap_policy`; UI cảnh báo trước khi bật (bật là mất tác dụng chống trùng cùng KTV/phòng).

**Ai được override:**

| Đường | Override | Điều kiện |
| --- | --- | --- |
| Hold/booking công khai | Không | Luôn chống trùng, không có tham số override |
| Nhân viên tạo lịch | Có | Policy `staff_override`, quyền `appointment.create`, hộp thoại xác nhận |
| Nhân viên sửa/duyệt/xác nhận đề xuất giờ | Có | Policy `staff_override`, quyền `appointment.approve` hoặc `appointment.update`, hộp thoại xác nhận |

- Request gửi `overrideOverlap: true` + `overrideReasonCode` (danh sách mã cố định, **không** free text); thiếu mã hoặc mã lạ → 400.
- Server kiểm policy **và** quyền + phạm vi sẵn có; **không thêm quyền mới**, không nới phạm vi.

**Engine.** Thêm `AvailabilityInput.ignoreOverlap?: boolean`; khi true chỉ bỏ **hai** bộ lọc trùng: cùng người làm (`packages/shared/src/booking-availability.ts:197-205`) và tài nguyên vượt `capacity` (`packages/shared/src/booking-availability.ts:183-191`). Không nới giờ mở cửa, ngày đóng, lead time, ca (`PERFORMER_OFF_SHIFT`, `apps/api/src/modules/booking/appointment-write.repository.ts:86-88`), kỹ năng/`requiresDoctor`.

**Không migration.** Không thêm ràng buộc DB (không `EXCLUDE`, không `btree_gist`) nên không có migration; giữ `pg_advisory_xact_lock` hiện có để tuần tự hoá theo người làm (`apps/api/src/modules/booking/appointment-write.service.ts:84`).

**Audit.** `appointment.overlap_override` ghi **cùng transaction** với thao tác lịch: mã lý do + id lịch bị trùng; không tên/SĐT khách, không danh sách (bất biến 7, 8).

**Hộp thoại xác nhận** hiện: giờ + KTV/phòng bị trùng (chỉ khi người xem có quyền xem lịch đó), ô chọn `overrideReasonCode`, và câu nhắc "lịch này sẽ chồng lên lịch khác". Huỷ là mặc định; nút xác nhận chỉ bật khi đã chọn mã lý do.

**UI.** Gặp `SLOT_TAKEN` khi policy cho phép: "Trùng với lịch của <KTV/phòng>" — không lộ tên/SĐT khách ngoài phạm vi người xem — và nút "Vẫn đặt". Lịch đã override mang nhãn "Đặt trùng" trong lịch và trong chi tiết lịch.

**Test bắt buộc (S18-02).** (1) `ignoreOverlap: true` vẫn từ chối khi sai giờ mở cửa / ngoài ca / thiếu kỹ năng — bốn ca âm. (2) Public hold không có đường override. (3) Policy `block` + `overrideOverlap` → 422 và không ghi audit override (S18-02 chốt mã lỗi lúc code). (4) Override thành công ghi audit cùng transaction với `appointment_id` + mã lý do.

## 4. Segment v2 (Q-86 mặc định (a))

**Contract.** `filterVersion: 1 | 2` (`packages/shared/src/segment-filter.ts:12`). v1 vẫn parse như cũ; version khác bị từ chối `UNSUPPORTED_VERSION` (`packages/shared/src/segment-filter.ts:98`). v2 = v1 + `includeCustomerIds`, `excludeCustomerIds`: mảng uuid, ≤ 200 mỗi danh sách, không trùng trong một danh sách, không giao nhau giữa hai danh sách.

```json
{ "filterVersion": 2, "includeCustomerIds": ["…"], "excludeCustomerIds": ["…"] }
```

**Kiểm dữ liệu (zod, dùng chung cho API và test).**

- Mỗi danh sách là mảng uuid, `max(200)`; uuid trùng trong một danh sách → `INVALID_FILTER`.
- Hai danh sách giao nhau → `INVALID_FILTER`; tổng JSON vượt `MAX_JSON` → `INVALID_FILTER`.
- v2 hoàn toàn rỗng (không `conds`, không id) giữ nguyên nghĩa v1 = qua `base_guards`; bảng test ở D4 phải phủ cả ca này.
- Mã lỗi của parser không đổi: `UNSUPPORTED_VERSION` và `INVALID_FILTER`.

**Giới hạn JSON.** `MAX_JSON` 8192 → 32768 (`packages/shared/src/segment-filter.ts:13`), **và** hai CHECK của DB phải nới cùng lúc: `segments_filter` (`apps/api/db/migrations/0067_s6_segments_campaigns.sql:27`) và `campaigns_filter_snapshot` (`apps/api/db/migrations/0067_s6_segments_campaigns.sql:94`). 0067 **không được sửa**; S18-06 tạo migration mới, số kế tiếp sau migration cao nhất trên `origin/dev` (hiện là `apps/api/db/migrations/0104_s11_customer_sessions.sql`), rebase `origin/dev` và đếm lại ngay trước khi tạo.

**SQL.** `base_guards AND (conds OR c.id = ANY(include)) AND NOT (c.id = ANY(exclude))`; `base_guards` = `c.merged_into_id IS NULL` + `c.source <> 'zalo_sync'` (`packages/shared/src/segment-sql.ts`). Hai danh sách cùng rỗng ⇒ SQL ra **y hệt** v1, không đổi hành vi segment cũ. `conds` rỗng mà include khác rỗng ⇒ chỉ khách trong include (cờ `onlyIncluded`, D4).

**Ghi.** Mọi id phải thuộc tenant và nằm trong phạm vi `customer.view` của người ghi, thiếu thì **404**; id đã gộp (`merged_into_id`) bị từ chối. Snapshot campaign chép **cả hai** danh sách lúc duyệt và ghi `filter_version = 2`; sửa segment sau khi duyệt không đổi campaign đã duyệt.

**Áp dụng.** Preview, eligibility và dispatch dùng chung `buildSegmentWhere`; sau đó vẫn áp opt-out, tần suất, khung giờ, khách vừa chat tay trong 24h và hạn mức khách chưa kết bạn. Preview trả bốn số:

```json
{ "total": 128, "includedAdded": 12, "excludedRemoved": 3, "remaining": 137 }
```

`total` = kết quả `conds` + `base_guards`; `includedAdded` = id include cộng thêm sau khi trừ phần đã có trong `total`; `excludedRemoved` = id exclude bị loại; `remaining` = số thực sự còn lại. Tên khách cho chip lấy qua endpoint batch có kiểm RLS (S18-07; hiện `apps/api/src/modules/customer/` chưa có endpoint này), SĐT che theo quyền.

**Chỗ đọc v1 phải nhận v2** (đều trong `apps/api/src/modules/campaign/`): `campaign-daily.repository.ts`, `campaign-daily.scan.ts`, `segment-preview.service.ts`, `segment.service.ts`, `segment.repository.ts`, `segment.controller.ts` (DTO enum `[1]` → `[1, 2]`).

## 5. Bất biến và rủi ro

**Bất biến liên quan.**

- (1) Tenant + phạm vi: mọi id include/exclude kiểm trong `withTenant` và phạm vi người ghi; sai → **404**, không phải 403 hay danh sách rỗng.
- (2) Quyền kiểm ở server cho cả override trùng và ghi segment; không thêm quyền mới, không leo thang phạm vi.
- (6) Campaign chỉ nhắn khách có trong CRM: `zalo_sync` bị loại bằng `base_guards`, kể cả khi được thêm tay.
- (7) SĐT che ở chip/preview; log, outbox và audit chỉ mang id + mã lý do, không danh sách khách/PII.
- (8) Audit `tenant.settings_changed` chỉ ghi mã khoá; audit override ghi cùng transaction với thao tác lịch.

**Rủi ro.**

- Cổng `START_NOT_ON_STEP` đổi hành vi client gọi thẳng mốc lệch bước (hôm nay lọt) → test hồi quy + thông báo UI rõ ở cả form công khai và form nhân viên. (a)
- Ngữ nghĩa OR/include và "hai danh sách rỗng" dễ sai một chiều → preview và dispatch dùng đúng một `buildSegmentWhere`, có bảng test 4 tổ hợp. (b)
- Số migration cạnh tranh với S11 đang chạy song song → rebase `origin/dev` ngay trước khi tạo, không sửa 0067. (c)
- Bật `staff_override` làm mất tác dụng chống trùng cùng KTV/phòng → cảnh báo trước khi bật, nhãn trên lịch đã override, audit đủ để truy lại. (d)

**Nơi xử lý:** (a) S18-03 cùng S18-04/-05; (b) S18-06 cùng S18-07; (c) S18-06; (d) S18-02.

## 6. Bản đồ file theo task

Đường dẫn đầy đủ trong repo; `✱` là file tạo mới. Số dòng là trạng thái `dev` ngày 15/12/2026, S18-0x phải `git grep` lại trước khi sửa.

| Task | Sửa | Tạo mới (✱) | Test |
| --- | --- | --- | --- |
| S18-02 | `packages/shared/src/booking-templates.ts:128-165`; `packages/shared/src/booking-availability.ts:183-205`; `apps/api/src/modules/booking/availability.repository.ts:95`; `apps/api/src/modules/booking/tenant-booking.service.ts:17-55`; `apps/api/src/modules/booking/appointment-write.repository.ts:86-92`; `apps/api/src/modules/booking/appointment-write.service.ts:84`; `apps/api/src/modules/booking/appointment-proposal-confirm.repository.ts:63`; `apps/web/components/appointments/appointment-form.tsx`; `apps/web/components/settings/booking/booking-settings-page.tsx`; `apps/web/messages/vi.json` | ✱ `apps/web/components/settings/booking/overlap-policy-card.tsx` | `packages/shared/src/booking-availability.test.ts`; `apps/api/test/booking/tenant-booking-http.test.ts` |
| S18-03 | `packages/shared/src/booking-templates.ts`; `packages/shared/src/booking-availability.ts:229-253` (thêm `isStartAllowed`); `apps/api/src/modules/booking/availability.service.ts:27-73`; `apps/api/src/modules/booking/hold.service.ts:116`, `apps/api/src/modules/booking/hold.service.ts:251`, `apps/api/src/modules/booking/hold.service.ts:344`; `apps/api/src/modules/booking/appointment-write.repository.ts:89`; `apps/api/src/modules/booking/appointment-proposal-confirm.repository.ts:63`; `apps/api/src/modules/booking/public/public-booking.service.ts:143`; `apps/api/src/modules/portal/public/portal-public.service.ts:214`; `apps/api/src/modules/booking/tenant-booking.service.ts` | ✱ `apps/web/components/settings/booking/start-mode-card.tsx` | `packages/shared/src/booking-availability.test.ts`; `apps/api/test/booking/hold.test.ts` |
| S18-04 | `apps/web/components/public-booking/time-step.tsx`; `apps/web/lib/public-booking/api.ts`; `apps/web/lib/public-booking/model.ts`; `apps/web/messages/vi.json` | — | `apps/web/test/public-booking-*.test.ts(x)` |
| S18-05 | `apps/web/components/appointments/appointment-form.tsx:77-153`; `apps/web/components/appointments/decision-dialogs.tsx` | — | `apps/web/test/appointment-form*.test.ts(x)` |
| S18-06 | `packages/shared/src/segment-filter.ts:12-13`; `packages/shared/src/segment-filter.ts:98-176`; `packages/shared/src/segment-sql.ts`; `apps/api/src/modules/campaign/segment.controller.ts:41-69`; `apps/api/src/modules/campaign/segment.service.ts`; `apps/api/src/modules/campaign/segment.repository.ts`; `apps/api/src/modules/campaign/segment-preview.service.ts:49-53`; `apps/api/src/modules/campaign/segment-preview.repository.ts`; `apps/api/src/modules/campaign/campaign-eligibility.repository.ts`; `apps/api/src/modules/campaign/campaign-eligibility.service.ts`; `apps/api/src/modules/campaign/campaign-daily.repository.ts:125`; `apps/api/src/modules/campaign/campaign-daily.scan.ts:75`; `apps/api/src/db/schema/index.ts:4734`; `apps/api/src/db/schema/index.ts:4897-4898` | ✱ `apps/api/db/migrations/<next>_s18_segment_filter_v2.sql`; thêm mục vào `apps/api/db/migrations/meta/_journal.json` (sau migration cao nhất trên `dev`) | `packages/shared/src/segment-filter.test.ts`; `apps/api/test/campaign/segments-http.test.ts`; `apps/api/test/campaign/segment-preview.test.ts`; test-sql `apps/api/test/db/segments-campaigns.test.sql` cho CHECK 32768 |
| S18-07 | `apps/web/components/campaign/segment-editor.tsx`; `apps/web/components/campaign/segment-filter-fields.tsx`; `apps/web/components/campaign/segment-preview.tsx`; `apps/web/components/campaign/wizard-step-audience.tsx`; `apps/web/lib/campaign/segment-draft.ts`; `apps/web/lib/campaign/segment-queries.ts`; `apps/api/src/modules/customer/customer.controller.ts` (endpoint batch-names; hiện chưa có) | ✱ `apps/web/components/campaign/customer-pick-section.tsx` | `apps/web/test/segment-*.test.ts(x)` |
| S18-08 | `apps/web/components/settings/booking/skills-panel.tsx:69`, `apps/web/components/settings/booking/skills-panel.tsx:163-226` | ✱ `apps/web/components/settings/booking/skills-filter.tsx` (tùy chọn) | `apps/web/test/settings-booking-skills.test.tsx` |
| S18-09 | `apps/web/components/settings/booking/booking-settings-page.tsx:75-119`; `apps/web/components/settings/booking/setup-step.tsx`; `apps/web/components/settings/booking/setup-checklist.tsx:12-16` | — | `apps/web/test/settings-booking-checklist.test.tsx` |
| S18-10 | `apps/web/components/dashboard/dashboard-page.tsx:46-79`; `apps/web/lib/dashboard/model.ts`; `apps/web/lib/dashboard/queries.ts`; chỉ đọc: `apps/api/src/modules/dashboard/dashboard-cards.ts:32-46`, `apps/api/src/modules/booking/appointments.controller.ts:109-130` | ✱ `apps/web/components/dashboard/next-appointments-card.tsx`; ✱ `apps/web/components/dashboard/priority-list.tsx` | `apps/web/test/dashboard-*.test.ts(x)` |
| S18-11 | `apps/web/components/appointments/schedule-views.tsx:110-165`; `apps/web/components/shifts/schedule-grid.tsx:84-260`; `apps/web/components/shifts/schedule-page.tsx`; `apps/web/components/shifts/schedule-list.tsx` | — | `apps/web/test/shifts-schedule-page.test.tsx` |
| S18-12 | `docs/design/README.md` | — | Playwright/E2E public booking + campaign |

## 7. Đối chiếu tham chiếu (cho leader)

| Chỗ sai | Đúng | Ghi chú |
| --- | --- | --- |
| `docs/plan/tasks/S18.md` S18-01/-02 dẫn US-BKG-18 (= "Tự duyệt", `docs/plan/user-stories/BKG-booking.md:241`) | US-BKG-22 (+ US-BKG-04) | US-BKG-18 là tự duyệt; US-BKG-22 là chính sách trùng lịch, US-BKG-04 thêm `startMode`/`exact` |
| S18-06 dẫn US-CMP-05 (= "Khung giờ gửi", `docs/plan/user-stories/CMP-campaign.md:70`) | US-CMP-01 + US-CMP-31 | US-CMP-05 là khung giờ gửi; segment v2 thuộc US-CMP-01 và US-CMP-31 |
| `preventOverlap` | `overlapPolicy` | Enum `block` / `staff_override`, mặc định `block` (D7) |
| `docs/plan/tasks/S18.md` link `../design/hallmark-proposal/…` không được track | Artifact ở checkout chủ dự án, ảnh đính vào PR | Không copy/link vào repo (D8) |
| S18-01 trạng thái | "xong phần tài liệu, chờ chủ dự án duyệt wireframe" | Chưa có phê duyệt của chủ dự án |

Lane không sửa `docs/plan/tasks/S18.md`; leader áp dụng bảng này.

## 8. Việc chờ chủ dự án

- Q-84, Q-85, Q-86 trong `docs/plan/open-questions.md` vẫn **Mở**; tài liệu này chỉ ghi mặc định an toàn. Đổi mặc định sau khi S18-02/-03/-06 đã bắt đầu = làm lại phạm vi phần đó.
- Duyệt wireframe dashboard, lịch tuần, skills grid và booking accordion (S18-01, làm cùng chủ dự án).
- Xác nhận tên enum `overlapPolicy` (thay `preventOverlap` trong task) và mã story `US-BKG-22`, `US-CMP-31`.
