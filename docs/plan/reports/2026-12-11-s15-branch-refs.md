# S15: các chỗ đọc cơ sở chính và `branch_id` của tài khoản/hội thoại

Nguồn: `git grep` trên `4bd26f9a`, 11/12/2026; chỉ code sản phẩm (không test, không `schema.d.ts`/`openapi.json` sinh). Quyết định: [ADR 0003](../adr/0003-multi-branch-zalo.md).

## A. `customers.primary_branch_id` / `primaryBranch`

**Trạng thái (12/12/2026): đã xóa.** Mọi hàng dưới đây đã xử lý; cột xóa ở migration 0100 (S15-07). Bảng giữ làm lịch sử.

| File | Dòng | Đọc gì | Task |
| --- | --- | --- | --- |
| `apps/api/src/db/schema/index.ts` | 1501, 1519, 1542, 1545, 1565 | Cột NOT NULL, FK, index `customers_primary_branch_idx`, index gần đây theo cơ sở | S15-07 |
| `apps/api/src/modules/customer/customer-scope.ts` | 11 | `CUSTOMER_RESOURCE.branchId` = cơ sở chính (gốc mọi phạm vi khách) | S15-06 |
| `apps/api/src/modules/customer/customer-read.repository.ts` | 56, 76, 80, 82, 181, 192, 193, 194, 197, 203, 254, 255 | Danh sách/chi tiết: phạm vi, `phoneFull`, `canEdit`, join tên cơ sở chính | S15-06 |
| `apps/api/src/modules/customer/customer-duplicates.repository.ts` | 18, 25, 52, 53, 54, 55 | Phạm vi + `primaryBranch` của cặp trùng | S15-06 |
| `apps/api/src/modules/customer/customer-merge.repository.ts` | 12, 85, 91, 92, 110, 111 | Phạm vi gộp, cơ sở chính hai hồ sơ | S15-06 |
| `apps/api/src/modules/customer/customer-merge.service.ts` | 36 | Trả `primaryBranch` | S15-06 |
| `apps/api/src/modules/customer/customer-export.repository.ts` | 14, 135, 138, 155, 156, 198 | Lọc xuất theo cơ sở chính, phạm vi view/export | S15-06 (cột xuất: S15-07) |
| `apps/api/src/modules/customer/customer-export.job.ts` | 202 | Cột xuất `primary_branch` | S15-06 (xóa cột: S15-07) |
| `apps/api/src/modules/customer/import/import.repository.ts` | 178, 184, 186 | Nhập ghi `primary_branch_id` | S15-06 |
| `apps/api/src/modules/customer/import/import.job.ts` | 172 | Cơ sở của dòng nhập | S15-06 |
| `apps/api/src/modules/customer/customer-write.repository.ts` | 110, 117, 119 | Tạo tay ghi `primary_branch_id` | S15-06 |
| `apps/api/src/modules/customer/customer-write.service.ts` | 139, 144, 173 | Request `primaryBranchId`, audit `after` | S15-06 |
| `apps/api/src/modules/customer/customer.controller.ts` | 81, 154, 220, 263 | DTO `primaryBranch`, request `primaryBranchId` | S15-06 |
| `apps/api/src/modules/customer/customer.service.ts` | 295 | Trả `primaryBranch` | S15-06 |
| `apps/api/src/modules/customer/clinical/clinical-access.ts` | 29, 67, 70 | Phạm vi khách khi xem da | S15-06 |
| `apps/api/src/modules/customer/definitions.repository.ts` | 12, 173, 177 | Phạm vi sửa trường tùy biến | S15-06 |
| `apps/api/src/modules/customer/timeline/clinical.source.ts` | 12, 26, 29 | Phạm vi nguồn da của timeline | S15-06 |
| `apps/api/src/modules/customer/timeline/timeline.service.ts` | 52 | Phạm vi timeline | S15-06 |
| `apps/api/src/modules/booking/appointment.repository.ts` | 24 | Nhánh cơ sở chính trong phạm vi lịch | S15-06 |
| `apps/api/src/modules/booking/appointment-write.service.ts` | 64, 65 | Phạm vi khách khi tạo lịch | S15-06 |
| `apps/api/src/modules/booking/booking-link.service.ts` | 93, 94 | Phạm vi khách khi tạo link | S15-06 |
| `apps/api/src/modules/audit/audit-entry.ts` | 542 | Payload audit `primaryBranchId` | S15-06 |
| `apps/api/src/modules/chat/inbox.repository.ts` | 36, 39, 68, 106, 227, 230, 267, 268, 287 | Phạm vi SĐT/khách trong inbox, panel khách join cơ sở chính | S15-06 |
| `apps/api/src/modules/chat/inbox.service.ts` | 237, 238 | Panel khách `primaryBranchId/Name` | S15-06 |
| `apps/api/src/modules/chat/inbox.dto.ts` | 75, 76 | DTO panel khách | S15-06 |
| `apps/api/src/modules/chat/inbound/thread.repository.ts` | 45 | Ingest tạo khách ghi `primary_branch_id` | S15-06 ghi null; S15-14 thêm `provisional` |
| `apps/api/src/modules/dashboard/dashboard-cards.ts` | 97 | Thẻ khách mới theo phạm vi khách | S15-06 |
| `apps/api/src/modules/push/push-delivery.ts` | 106 | Phạm vi khách của push lịch | S15-06 |
| `apps/api/src/modules/campaign/campaign-enroll.repository.ts` | 205, 208, 262 | Khách theo cơ sở chính = cơ sở campaign | S15-08 |
| `apps/api/src/modules/campaign/campaign-trigger.consumer.ts` | 61 | Trigger `new_customer` đọc cơ sở chính | S15-08 |
| `apps/api/src/modules/campaign/campaign-enrollments.repository.ts` | 31 | Phạm vi khách khi xem lượt | S15-06 |
| `apps/api/src/modules/campaign/campaign-recipients.repository.ts` | 36 | Phạm vi khách khi xem người nhận | S15-06 |
| `apps/api/src/modules/campaign/segment-preview.repository.ts` | 90 | Phạm vi khách của xem trước segment | S15-06 |
| `packages/shared/src/campaign-eligibility.ts` | 80, 86 | So cơ sở chính với cơ sở campaign | S15-08 |
| `packages/shared/src/customers.ts` | 61, 79, 143, 264, 306 | Schema `primaryBranch`, cột xuất, request tạo | S15-07 (xóa) |
| `packages/shared/src/inbox.ts` | 114, 115 | Schema panel khách | S15-07 (xóa) |
| `apps/web/components/customers/add-customer-dialog.tsx` | 66 | Chọn cơ sở khi tạo khách | S15-11 |
| `apps/web/components/customers/clinical-note-form.tsx` | 32 | Cơ sở chính cho ghi chú da | S15-11 |
| `apps/web/components/customers/consent-tab.tsx` | 43, 44, 137, 138 | Cơ sở mặc định của đồng ý | S15-11 |
| `apps/web/components/customers/customer-list.tsx` | 302 | Cột cơ sở chính | S15-11 |
| `apps/web/components/customers/customer-profile.tsx` | 113 | Truyền cơ sở chính | S15-11 |
| `apps/web/components/customers/duplicates-notice.tsx` | 53 | Nhãn cơ sở chính | S15-11 |
| `apps/web/components/customers/merge-dialog.tsx` | 113 | Nhãn cơ sở chính | S15-11 |
| `apps/web/components/customers/overview-tab.tsx` | 159 | Cơ sở chính cho đặt lịch | S15-11 |
| `apps/web/components/customers/profile-header.tsx` | 72 | Nhãn "Cơ sở chính" | S15-11 |
| `apps/web/components/inbox/customer-panel.tsx` | 46 | Nhãn cơ sở chính trong panel | S15-11 |
| `apps/web/lib/appointments/queries.ts` | 141 | Lọc lịch theo cơ sở chính | S15-11 |
| `apps/web/lib/customers/queries.ts` | 64 | Request `primaryBranchId` | S15-11 |
| `apps/web/messages/vi.json` | 2788, 4138 | Chuỗi "Cơ sở chính" | S15-11 |
| `apps/web/tooling/ui-shots-customers-fixtures.mjs` | 26, 53 | Fixture ảnh UI | S15-11 |
| `apps/web/tooling/ui-shots-fixtures.mjs` | 48, 49 | Fixture ảnh UI | S15-11 |

Migration lịch sử không sửa: 0033 (cột, FK, index, GRANT), 0044 (`customers_branch_recent_idx`); S15-07 thêm migration xóa.

## B. `conversations.branch_id`

| File | Dòng | Đọc gì | Task |
| --- | --- | --- | --- |
| `apps/api/src/modules/chat/conversation-scope.ts` | 44, 51, 74–78, 108 | `CONVERSATION_VIEW`, `CONVERSATION_QUEUE`, `queueCovers` | S15-04 |
| `apps/api/src/modules/chat/inbox.repository.ts` | 118, 188, 256, 284 | Phạm vi, join tên cơ sở hội thoại | S15-04 |
| `apps/api/src/modules/chat/assignees/assignee-writes.ts` | 230, 234, 242 | Phạm vi `chat.assign` theo cơ sở hội thoại | S15-04 |
| `apps/api/src/modules/chat/recalled/recalled.repository.ts` | 55 | Phạm vi xem tin thu hồi | S15-04 |
| `apps/api/src/modules/chat/quick-replies/quick-replies.repository.ts` | 147 | Cơ sở để chọn tin mẫu | S15-04 |
| `apps/api/src/modules/chat/send/outbound.repository.ts` | 153, 174 | `queueCovers` khi gửi | S15-04 |
| `apps/api/src/modules/chat/notes/notes.repository.ts` | 60, 72 | Chép cơ sở vào `internal_notes` | S15-04 |
| `apps/api/src/modules/chat/sla/sla-check.ts` | 79, 91 | Lọc SLA theo cơ sở hội thoại | S15-04 |
| `apps/api/src/modules/chat/sla/sla-recipients.ts` | 24, 36, 51, 71 | Người nhận SLA theo `chat.assign` tại cơ sở hội thoại | S15-04 |
| `apps/api/src/modules/chat/sla/sla.repository.ts` | 103, 104 | Chép cơ sở vào `conversation_response_events` | S15-04 |
| `apps/api/src/modules/realtime/recipients.ts` | 128, 132 | `lostConversation(branchId)` → `queueCovers` | S15-04 |
| `apps/api/src/modules/realtime/chat-fanout.ts` | 141 | Cơ sở để tính người nhận realtime | S15-04 |
| `apps/api/src/modules/push/push-delivery.repository.ts` | 272 | Cơ sở để tính người nhận push | S15-04 |
| `apps/api/src/modules/report/response-times.repository.ts` | 44, 54, 60, 70 | Báo cáo phản hồi nhóm theo cơ sở | S15-04 |
| `apps/api/src/modules/customer/customer-read.repository.ts` | 237 | Cơ sở của hội thoại trong hồ sơ khách | S15-04 |
| `apps/api/src/modules/customer/timeline/chat-sources.ts` | 69, 90 | Timeline chat join cơ sở | S15-04 |
| `apps/api/src/modules/dashboard/dashboard-cards.ts` | 73 | Thẻ chờ trả lời theo `CONVERSATION_VIEW` | S15-04 |
| `apps/api/src/modules/booking/booking-link.service.ts` | 60 | Cơ sở của link đặt lịch từ hội thoại | S15-05 |
| `apps/api/src/modules/booking/appointment-proposal.repository.ts` | 39, 41 | Hội thoại cùng cơ sở với lịch | S15-05 |
| `apps/api/src/modules/customer/customer-merge.repository.ts` | 112 | Tập cơ sở khi gộp | S15-06 |
| `apps/api/src/modules/chat/inbound/thread.repository.ts` | 85 | Ingest chép cơ sở tạo vào hội thoại | giữ (M3) |
| `apps/api/src/db/schema/index.ts` | 1940, 2535, 2573, 4234, 4581 | FK theo cơ sở: `conversations`, `conversation_response_events`, `internal_notes` (giữ, M3); `booking_links` (S15-05); `campaigns` (S15-08) | giữ / S15-05 / S15-08 |

## C. `channel_accounts.branch_id`

| File | Dòng | Đọc gì | Task |
| --- | --- | --- | --- |
| `apps/api/src/modules/channel/channel-account.repository.ts` | 25, 93, 99, 137 | Danh sách theo cơ sở, đếm hạn mức, tạo tài khoản | S15-03 |
| `apps/api/src/modules/channel/channel-health.repository.ts` | 29, 50, 70, 107, 118 | `CHANNEL_ACCOUNT_RESOURCE`, sức khỏe join cơ sở | S15-03; `CHANNEL_ACCOUNT_RESOURCE` (cùng `dashboard-cards.ts:106`): S15-04 |
| `apps/api/src/modules/booking/appointment-notice.ts` | 62 | Tài khoản cùng cơ sở với lịch cho tin tự động | S15-05 |
| `apps/api/src/modules/booking/appointment-proposal.repository.ts` | 41 | Tài khoản `active` cùng cơ sở hội thoại | S15-05 |
| `apps/api/src/modules/campaign/campaign-eligibility.service.ts` | 34, 36 | Tài khoản phải thuộc cơ sở campaign | S15-08 |
| `apps/api/src/modules/campaign/campaign.repository.ts` | 148, 168 | Kiểm tài khoản thuộc cơ sở campaign | S15-08 |
| `apps/api/src/modules/channel/inbound/ingest.ts` | 49 | Chép vào ngữ cảnh ingest | giữ |
| `apps/api/src/modules/chat/send/send.processor.ts` | 87 | Chép vào ngữ cảnh gửi | giữ |

## D. Web và shared đọc `branchId`/`branchName` của tài khoản/hội thoại

| File | Dòng | Đọc gì | Task |
| --- | --- | --- | --- |
| `apps/web/components/channel/branch-accounts.tsx` | 27, 32, 33, 66, 76, 88, 92, 95, 100 | Một tài khoản mỗi cơ sở, tên cơ sở cho quét lại/gỡ | S15-11 |
| `apps/web/components/channel/channel-alert-bar.tsx` | 48 | Tên cơ sở trong cảnh báo | S15-11 |
| `apps/web/components/channel/channel-cards.tsx` | 66 | Tiêu đề thẻ theo cơ sở | S15-11 |
| `apps/web/components/channel/connect-dialog.tsx` | 53 | Kết nối theo `branchId` | S15-11 |
| `apps/web/components/channel/remove-dialog.tsx` | 20, 23, 31, 42, 52 | Gõ tên cơ sở để xác nhận gỡ | S15-11 |
| `apps/web/components/channel/rescan-dialog.tsx` | 20, 26, 79, 80 | Tên cơ sở khi quét lại | S15-11 |
| `apps/web/lib/channel/cards.ts` | 7, 24, 38 | Thẻ kênh theo cơ sở | S15-11 |
| `apps/web/components/inbox/composer.tsx` | 84, 99, 454 | Tên cơ sở cho tin mẫu | S15-04 (nhóm tin mẫu), S15-11 (nhãn) |
| `apps/web/components/inbox/conversation-row.tsx` | 74 | Nhãn cơ sở của dòng hội thoại | S15-11 |
| `apps/web/components/inbox/conversation-view.tsx` | 267, 336 | Nhãn cơ sở, truyền cho composer | S15-11 |
| `apps/web/components/inbox/customer-panel.tsx` | 126 | Cơ sở hội thoại cho đặt lịch | S15-11 |
| `apps/web/components/inbox/inbox-alerts.tsx` | 69 | Tên cơ sở khi kênh rớt | S15-11 |
| `apps/web/components/inbox/list-filters.tsx` | 36, 83 | Bộ lọc tài khoản hiện tên cơ sở | S15-11 |
| `apps/web/components/inbox/quick-reply-picker.tsx` | 23, 29, 49, 80, 82 | Nhóm tin mẫu theo một cơ sở | S15-04 (nhóm tin mẫu), S15-11 (nhãn) |
| `apps/web/lib/inbox/quick-replies.ts` | 41, 46, 48, 50, 51, 53, 54 | `groupQuickReplies` theo một cơ sở | S15-04 (nhóm tin mẫu), S15-11 (nhãn) |
| `apps/web/lib/inbox/model.ts` | 54, 62 | Phạm vi `branchIds` của người dùng trong inbox | S15-04 |
| `apps/web/lib/campaign/preview.ts` | 8, 15, 18, 21, 22, 25 | Lọc/sắp tài khoản theo cơ sở | S15-08 |
| `packages/shared/src/campaign-api.ts` | 46, 74, 112, 195 | `branchId` của campaign | S15-08 |
| `packages/shared/src/campaign-continuous.ts` | 149, 207 | Một `channelAccountId` theo cơ sở | S15-08 |
| `packages/shared/src/campaign-enrollment.ts` | 55, 59, 64 | So cơ sở lịch với cơ sở campaign | S15-08 |
| `packages/shared/src/channel-accounts.ts` | 20, 38, 44 | Schema tài khoản, bộ lọc, request kết nối | S15-03 |
| `packages/shared/src/channel-health.ts` | 54, 76 | Schema sức khỏe kênh | S15-03 |
| `packages/shared/src/realtime.ts` | 124, 132 | Payload realtime hội thoại | S15-04 |
| `packages/shared/src/inbox.ts` | 49, 85 | Bộ lọc `branchIds`, schema hội thoại | S15-04 |

## E. `apps/zalo-gateway`

`git grep -ni branch -- apps/zalo-gateway/src` (không tính test): không có kết quả. Không đổi.

## Test phụ thuộc và lệnh quét

199 dòng test đọc `primary_branch`/`primaryBranch` (S15-06/07 cập nhật, không nới); nhiều nhất: `apps/api/test/customer/customer-create-http.test.ts` (25), `packages/shared/src/customers.test.ts` (22), `apps/api/test/customer/customer-list-http.test.ts` (8), `apps/api/test/customer/customer-created-event.test.ts` (8), `apps/api/test/campaign/campaign-send.serial.test.ts` (8), `apps/api/test/db/customers-conversations.test.sql` (7).

Sau S15-07 (M19), lệnh sau phải rỗng:

```sh
git grep -nE "primary_branch|primaryBranch" -- apps packages ':!apps/api/db/migrations'
```
