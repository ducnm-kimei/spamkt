# S11-01: bàn giao tra SĐT (`findUser`) cho S11-03/04/05

**Trạng thái:** viết cùng phase S11-01c. Task S11-01 **chưa** được đánh dấu xong: còn cổng task, cổng sprint, review và các việc nêu ở cuối file.

## Cách gọi từ lõi

- `PhoneLookupClient.lookup({ tenantId, channelAccountId, phone })` (`apps/api/src/modules/channel/phone-lookup.client.ts`, export từ `ChannelModule`) trả `{ requestId, result }`, `result` là `PhoneLookupResult` của `@spamkt/shared`.
- `tenantId` và `channelAccountId` do **server** chọn từ ngữ cảnh tin cậy, không bao giờ lấy từ client. Chưa có route nào gọi client này.
- Client chỉ gửi lệnh khi tài khoản là của tenant (RLS), `active`, `zalo_personal`, `running`, `connected`; kiểm lại trước khi trả kết quả. Chờ tối đa 10 giây; không cache ở lõi (gateway cache `found` theo phiên).
- Sai đầu vào ném `PhoneLookupInputError` (mã cố định, không kèm đầu vào). Không trả lời, lỗi Redis/DB → `failed/timeout`. Tài khoản không đủ điều kiện → `not_connected`.

## Tuple bàn giao

`(tenantId, channelAccountId, SĐT chuẩn E.164, uid, globalId có thể null)`; `requestId` chỉ để tương quan.

- Tra được **không** chứng minh người dùng sở hữu SĐT.
- S11-03/04/05 gắn tuple phía server này vào mã xác minh và giữ tới khi proof được dùng (cột S11-02 theo `docs/plan/erd.md` §18: `sender_channel_account_id`, `lookup_uid`, `lookup_global_id`).
- `uid`, tài khoản, `globalId`, `customerId` do client gửi lên không bao giờ thay được tuple này.
- Khớp khách dùng lại `customer_global_ids` và khóa S15-14 (`apps/api/src/modules/customer/customer-global-id.ts`, `lockGlobalId` / `globalIdOwner`). Không lập kho thứ hai, không so `uid` giữa hai tài khoản.
- Tra SĐT không ghi CRM.
- Không log, không đưa vào DTO, audit hay outbox: SĐT đầy đủ, `uid`, `globalId`.

## Kiểm lại SDK (ngoại tuyến, không nâng cấp, không gọi thật)

- `apps/zalo-gateway/package.json` ghim `zca-js` `2.2.0`.
- Integrity trong `package-lock.json` (`node_modules/zca-js`): `sha512-pBU0T0/uadH3Neq7yMssUmE769VVuqKhL8YD1HqQQG8e6lkwueAopNu0vhJdqiJRHZdPIEomT2FxRzauOx4pgA==`, khớp bằng chứng `sdk-evidence-zca-js-2.2.0.md` (sha256 `bef1c9d7ded543e0d70ceaa21ef3611d78ae98811191989cac067a653f28e603`).

Danh sách tương thích theo bằng chứng đó:

| Mục | Quan sát ở 2.2.0 |
| --- | --- |
| Đầu vào | Chuỗi SĐT; rỗng → `ZaloApiError("Missing phoneNumber")`, không mã |
| Số bắt đầu bằng `0` | Khi ngôn ngữ `vi` bị đổi thành `84…`; số khác (vd. `16502530000`) giữ nguyên, không thêm `+` |
| Lỗi nhà cung cấp | Ném trước callback, nên mã 216 không bị nuốt ở bản dựng này |
| Mã lỗi | `number \| null`; ý nghĩa từng số **chưa** xác lập, adapter trả `failed/provider_error` |
| Kết quả | `UserBasic`, lấy `uid` và `globalId` (thiếu/rỗng → `null`) |

Chưa chạy / chưa phủ: không gọi Zalo thật; không đo giới hạn tốc độ; `handleZaloResponse` chỉ xem phần tạo lỗi; phase này không đọc lại `dist/` đã cài (host không có `node_modules`).

SDK giả trả `found`, mã lỗi và kết quả sai dạng theo `lookups.json`; `not_found` / `blocked` / `rate_limited` / `not_connected` có sẵn ở `FakeChannel.lookupNext`. Tất cả là giả lập, **không** phải mã thật của nhà cung cấp.

## Việc còn lại cho chủ dự án

- Zalo thật có chấp nhận số ngoài `+84` hay không: **chưa kiểm**.
- Mã thật khi không tìm thấy, khách chặn tìm (riêng tư), bị giới hạn: **chưa kiểm**.
- Tốc độ tra an toàn (Q-01): **chưa giải quyết**. 30 lượt/giờ là cơ chế chặn, không phải bằng chứng an toàn.
