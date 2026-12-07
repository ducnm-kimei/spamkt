# App khách hàng và nhiều cơ sở — chủ dự án trả lời bổ sung (07/12/2026)

Chủ dự án trả lời trong hội thoại ngày 07/12 sau khi rà plan. Khi mâu thuẫn, **file này thắng** [U1–U16](2026-12-07-customer-app-unified.md), D1–D12 và mọi báo cáo. Diễn giải do người soạn tự bổ sung được ghi rõ là **diễn giải**.

## Đã chốt

| # | Chủ đề | Quyết định |
|---|---|---|
| A1 | Liên kết CRM (thay U9) | Mã gửi qua Zalo đúng là đủ: **tự liên kết hồ sơ theo SĐT**, không đối chiếu họ tên/ngày sinh, không còn trạng thái "chưa liên kết". Không có hồ sơ → tạo mới. Form đăng ký: họ tên, mật khẩu, đồng ý điều khoản; không bắt ngày sinh; họ tên nhập vào không ghi đè hồ sơ có sẵn. Dữ liệu da vẫn cần đủ hai đồng ý và audit (U10). |
| A2 | Tài khoản gửi mã | Dùng Zalo đang kết nối; Chủ sở hữu chọn một tài khoản (U7). Chưa dùng Zalo riêng, đổi sau nếu cần. |
| A3 | Khách thấy gì trong dữ liệu da (Q-78) | **Chủ sở hữu cài đặt cho toàn spa.** Diễn giải: "toàn hệ thống" = toàn tenant; hai công tắc mặc định cho ảnh và ghi chú mới; chưa cài thì buổi và ảnh mới hiện, ghi chú bác sỹ ẩn, dữ liệu có trước ẩn. Công tắc từng mục vẫn giữ. |
| A4 | Quyền app khách (Q-82) | Theo đề xuất: `portal.settings` Chủ sở hữu `all`, Quản lý `branch`; `customer.portal_invite`, `customer.package` Chủ sở hữu `all`, Quản lý `branch`, Sale `assigned`; Bác sỹ/KTV không. Chọn tài khoản gửi và cài đặt A3 chỉ Chủ sở hữu. |
| A5 | Nhắc gia hạn (Q-83) | Chỉ khi gói còn **≤ 1 buổi**. Không nhắc theo hạn ngày; không tự nhắn khách. |
| A6 | Điều khoản đăng ký | Lưu thời điểm và phiên bản khách đồng ý. [Bản nháp](../customer-app-terms-draft.md) phải được chủ dự án/pháp lý duyệt trước khi bật cho spa thật; không chặn code. |
| A7 | Khách chung toàn spa | **Một người một hồ sơ, chung cho toàn spa**, không có bộ khách riêng theo cơ sở. Khẳng định lại Q-27 (4) phương án B: bỏ "cơ sở chính" trong phân quyền. Thay brief §5 ở điểm Quản lý chỉ xem khách của cơ sở được gán. Sale/KTV vẫn `assigned`. Phạm vi của Quản lý theo A12; xuất danh sách giữ mặc định hiện tại (A12). |
| A8 | Nội dung chat | Đi theo tài khoản Zalo: nhiều cơ sở dùng chung một Zalo thì chat chung; mỗi cơ sở một Zalo thì chat riêng. |
| A9 | Lịch làm nhiều cơ sở | Làm **ngay, thành sprint S15**, sau khi S8 đóng và **trước S11** (số sprint không phải thứ tự chạy). S10 chạy song song được. |
| A10 | Dữ liệu hiện có | Chưa go-live nên không có hồ sơ trùng cần dọn; không viết công cụ dọn dữ liệu cũ. |
| A11 | Đổi số điện thoại | Khách tự đổi số: chấp nhận rủi ro, không xử lý. Nhân viên sửa SĐT trong hồ sơ: tài khoản app **vẫn gắn hồ sơ đó**, đăng nhập và nhận mã bằng số cũ; đăng ký số mới tạo thêm một tài khoản cùng hồ sơ. |
| A12 | Quản lý (thay A4 ở phạm vi khách) | **Thấy toàn bộ khách của spa**, gồm dữ liệu da và SĐT đầy đủ (vẫn cần đồng ý và audit mỗi lần xem). `customer.view`, `customer.edit`, `customer.clinical.view`, `customer.clinical.note`, `customer.phone.full` của Quản lý hệ thống thành `all`. `customer.export`, `customer.import` vẫn mặc định tắt. **Diễn giải:** `customer.portal_invite`, `customer.package` của Quản lý cũng thành `all`; `portal.settings` giữ `branch`. Áp dụng khi S15 làm; trước đó theo A4. |
| A13 | Campaign | Quản lý gửi được cho **toàn bộ khách trong spa**. Quy tắc bảo vệ và hạn mức theo tài khoản giữ nguyên; mỗi Zalo chỉ gửi cho khách đã có hội thoại với nó. **Diễn giải:** Quản lý chọn được mọi Zalo; mỗi khách nhận tối đa một lần mỗi campaign, qua Zalo khách chat gần nhất. |
| A14 | Ai nhắn khách | Sale và KTV của cơ sở không được dùng Zalo đó thì không nhắn được; trong cơ sở được dùng, theo quyền hiện có (`assigned`, hàng chờ). Chủ sở hữu, Quản lý, Bác sỹ theo brief §5. Thay câu "chỉ nhân viên được giao nhắn được" của Q-27 (4) ở phần Chủ sở hữu/Quản lý/Bác sỹ. |
| A15 | Cơ sở dùng Zalo nào | Chủ sở hữu cài cho từng cơ sở **danh sách Zalo được dùng** (n–n). Nhân viên thấy hội thoại của Zalo mà cơ sở mình được dùng, trong phạm vi quyền; trả lời đi đúng Zalo của hội thoại. Tin tự động (xác nhận, nhắc lịch) đi qua Zalo khách chat gần nhất trong danh sách của cơ sở có lịch; chưa chat thì Zalo mặc định của cơ sở. Mã xác thực app vẫn qua tài khoản ở A2. |
| A16 | Hạn mức Zalo mỗi tài khoản | Tra SĐT **30 lượt/giờ** (chủ dự án cho biết Zalo chặn cứng ở 40). Gửi tin chỉ giãn cách: **tối thiểu 2 giây + ngẫu nhiên tới 1 giây**; **bỏ trần theo giờ và theo ngày** cho mọi loại tin, kể cả campaign. Chat tay vẫn ưu tiên. Giữ khung giờ, tần suất mỗi khách, opt-out, bỏ khách đang chat, tự tạm dừng khi lỗi, hạn mức khách chưa kết bạn (3/giờ, 25/ngày). Đổi bất biến 6 khi code (S15-13). |
| A17 | Gộp khách theo `globalId` | Trong cùng một spa, cùng `globalId` là cùng một hồ sơ, kể cả khi chưa biết SĐT. `uid` vẫn lưu theo từng tài khoản để gửi. Không lấy được `globalId` thì không đoán. Cơ sở: phép thử 07/12 (`docs/research/zca-spike/REPORT.md` mục 7). Đổi bất biến 5 khi code (S15-14). |

## Phạm vi S15 (đầu vào cho task thiết kế)

- Bảng nối tài khoản Zalo – cơ sở (n–n, A15), Zalo mặc định mỗi cơ sở, màn cài đặt chỉ Chủ sở hữu. Một Zalo một phiên, một hàng đợi gửi (Q-27 phương án (a)). Hội thoại Zalo chung không thuộc cơ sở nào; Chủ sở hữu/Quản lý xem tất cả; Sale của mọi cơ sở dùng chung thấy hàng chờ (**diễn giải** theo A8, chủ dự án không phản đối).
- `channel.connect` thêm cho role hệ thống Quản lý (Q-27 (3)); gỡ Zalo đang dùng chung chỉ Chủ sở hữu (**diễn giải**, chủ dự án không phản đối). Sửa bất biến 3 trong `CLAUDE.md`, skill `zalo-channel`, `permissions.md` cùng PR code.
- Quyền Quản lý theo A12, campaign theo A13.
- Bỏ `customers.primary_branch_id`; định nghĩa lại phạm vi `customer.view`/`customer.edit`/tạo lịch, campaign, nhập/xuất, báo cáo đang dựa vào cột này.
- Mỗi cơ sở một Zalo: nối hồ sơ theo SĐT Zalo trả (S15-09) và theo `globalId` (A17, S15-14).
- Giới hạn cơ sở: Q-27 ghi mỗi gói một cơ sở cho tới khi làm xong, nhưng migration `0013` đặt gói dùng thử 2 cơ sở; task thiết kế phải đối chiếu.

## Diễn giải kỹ thuật (chủ dự án chưa chốt thành quyết định riêng)

- **Liên kết khi hồ sơ chưa có SĐT** (bổ sung A1/A17): sau SĐT, dò `zalo_uid` trên đúng tài khoản gửi, rồi `globalId` từ kết quả lookup đã xác minh trong cùng tenant trước khi tạo mới. Proof giữ tuple tenant/account/UID/globalId ở server; không nhận định danh do client khai. Các định danh trỏ tới hồ sơ khác nhau thì không tự gộp/ghi đè; trả lỗi trung tính ở app để nhân viên/hỗ trợ xử lý.
- **Tra hồ sơ lỗi hoặc thiếu `globalId`**: vẫn lưu và xử lý tin theo UID/tài khoản; lưu việc tra lại bền, có backoff/hạn mức. Tra lại thành công bổ sung định danh còn thiếu; nếu đã phát sinh hai hồ sơ thì giữ riêng và báo xung đột cho nhân viên có quyền, không âm thầm chuyển hội thoại/dữ liệu. Luồng gộp hiện tại cần bằng chứng cùng SĐT; cặp chỉ trùng globalId chưa có SĐT cần hỗ trợ kỹ thuật, không coi đã có màn gộp cho trường hợp này. Đây là giới hạn an toàn của V1; không thêm công cụ dọn dữ liệu cũ (A10).
- **Che mã ở gateway**: gateway thay 6 chữ số của tin mã tự gửi **trước** khi ghi hàng đợi bền. Đây là sửa nội dung sự kiện thô có chủ đích; sự kiện vẫn được ghi (bất biến 4). S11-04 cần `zalo-reviewer`.
- Sender ở A2 chỉ gửi mã; thông báo lịch theo A15 (thay U7/U13 ở điểm dùng chung một tài khoản).

## Rủi ro đã biết

- Nhân viên sửa SĐT vì trước đó nhập nhầm số của người khác, và người đó đã đăng ký: họ vẫn đăng nhập và xem được hồ sơ (A11, V1 không có gỡ liên kết). "Đăng xuất app khách" không chặn đăng nhập lại.
- Số đổi chủ, dùng chung, hoặc nhân viên nhập sai SĐT: người xác minh được số đó thấy hồ sơ cũ, kể cả dữ liệu da nếu hồ sơ đã đồng ý lưu (người đó tự bấm đồng ý xem). V1 không có gỡ liên kết.
- Người cầm điện thoại của Zalo gửi mã đọc được mã, nên có thể đặt lại mật khẩu khách.
- Gộp theo `globalId` mới thử ba người trên một cặp tài khoản trong một ngày; Zalo đổi cách cấp mã thì gộp nhầm sẽ trộn dữ liệu hai khách.
- Sau khi S15-13 triển khai A16, không còn trần gửi chung theo giờ/ngày; campaign lớn có thể làm Zalo bị khóa, tốc độ an toàn chưa đo (Q-01). Hạn mức khách chưa kết bạn vẫn giữ; Q-49 (b) hiện coi mọi khách campaign là chưa rõ quan hệ.

## Việc trước S11

Thử gửi mã tới số chưa kết bạn đã chạy một lần ngày 07/12 (tin tới và người nhận trả lời); chưa thử người chặn tin lạ.
