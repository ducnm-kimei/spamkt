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
| A7 | Khách chung toàn spa | **Một người một hồ sơ, chung cho toàn spa**, không có bộ khách riêng theo cơ sở. Khẳng định lại Q-27 (4) phương án B: bỏ "cơ sở chính" trong phân quyền. Thay brief §5 ở điểm Quản lý chỉ xem khách của cơ sở được gán. Sale/KTV vẫn `assigned`. Dữ liệu da, xem SĐT đầy đủ, xuất danh sách giữ quyền đang có. |
| A8 | Nội dung chat | Đi theo tài khoản Zalo: nhiều cơ sở dùng chung một Zalo thì chat chung; mỗi cơ sở một Zalo thì chat riêng. |
| A9 | Lịch làm nhiều cơ sở | Làm **ngay, thành sprint S15**, sau khi S8 đóng và **trước S11** (số sprint không phải thứ tự chạy). S10 chạy song song được. |
| A10 | Dữ liệu hiện có | Chưa go-live nên không có hồ sơ trùng cần dọn; không viết công cụ dọn dữ liệu cũ. |

## Phạm vi S15 (đầu vào cho task thiết kế)

- Một Zalo dùng chung nhiều cơ sở, một phiên, một hàng đợi gửi (Q-27 phương án (a) theo đề xuất). Hội thoại Zalo chung không thuộc cơ sở nào; Chủ sở hữu/Quản lý xem tất cả; Sale của mọi cơ sở dùng chung thấy hàng chờ (**diễn giải** theo A8, chủ dự án không phản đối).
- `channel.connect` thêm cho role hệ thống Quản lý (Q-27 (3)); gỡ Zalo đang dùng chung chỉ Chủ sở hữu (**diễn giải**, chủ dự án không phản đối). Sửa bất biến 3 trong `CLAUDE.md`, skill `zalo-channel`, `permissions.md` cùng PR code.
- Bỏ `customers.primary_branch_id`; định nghĩa lại phạm vi `customer.view`/`customer.edit`/tạo lịch, campaign, nhập/xuất, báo cáo đang dựa vào cột này.
- Mỗi cơ sở một Zalo: đọc SĐT Zalo trả cho bạn bè/người trong danh bạ để nối vào hồ sơ có sẵn thay vì tạo mới. Người lạ: kiểm chứng `globalId` bằng **hai tài khoản Zalo thử nghiệm** (Q-07). Chưa đạt thì không gộp theo Zalo ID giữa hai tài khoản (bất biến 5), gộp theo SĐT.
- Giới hạn cơ sở: Q-27 ghi mỗi gói một cơ sở cho tới khi làm xong, nhưng migration `0013` đặt gói dùng thử 2 cơ sở; task thiết kế phải đối chiếu.

## Rủi ro đã biết

- Số đổi chủ, dùng chung, hoặc nhân viên nhập sai SĐT: người xác minh được số đó thấy hồ sơ cũ, kể cả dữ liệu da nếu hồ sơ đã đồng ý lưu (người đó tự bấm đồng ý xem). V1 không có gỡ liên kết.
- Người cầm điện thoại của Zalo gửi mã đọc được mã, nên có thể đặt lại mật khẩu khách.
- Người lạ chưa biết SĐT vẫn có thể có hai hồ sơ nếu nhắn hai Zalo khác nhau, tới khi Q-07 đạt.

## Việc trước S11

Chủ dự án chuẩn bị tài khoản Zalo thử nghiệm và số chưa kết bạn để thử gửi mã; tài khoản thứ hai cho Q-07.
