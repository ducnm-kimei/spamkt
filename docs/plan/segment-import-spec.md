# Upload danh sách khách vào segment

Trạng thái: **đã code, chưa merge** (quyết định 106 của `erd.md`) · Ngày: 2026-12-25 · Bất biến 1, 2, 5, 6, 7, 8 · Dựa trên `customer-import-match-spec.md` và `decisions/2026-12-25-campaign-audience-options.md`

## 1. Đã chốt (chủ dự án)

- Tra Zalo theo SĐT: tra nền 25 lượt/giờ **mỗi** tài khoản Zalo (25/12/2026; trước đó 30).
- Tra ra Zalo chưa có trong hệ thống: **tạo khách mới** (25/12/2026).
- Global ID là căn cứ chính xác nhất để nhận khách cũ; tên chỉ dùng khi không có ID để so (25/12/2026).
- Không chắc chắn là ai: **chờ nhân viên** chọn gộp hoặc khách mới (25/12/2026).
- Không ghép chỉ vì trùng tên Zalo; việc tra SĐT mới là bằng chứng (24/12/2026).

## 2. Vì sao không so một tên

Đo chỉ đọc ngày 25/12/2026, Spa Ngọc Bích (9.947 khách có Zalo):

- Tên gợi nhớ khác tên Zalo ở 6.877 khách, giống ở 79 khách.
- Trong 1.433 khách đã có họ tên (phần lớn do import ghép đúng), tên Zalo giống hệt họ tên chỉ 281 (20%); tên gọi có trong tên Zalo 1.105 (77%); có trong tên gợi nhớ 1.413 (99%, cao một phần vì import ghép bằng chính tên này).

Tên tra ra là tên khách tự đặt trên Zalo, nên **chỉ so với tên Zalo trong hệ thống** (`customers.display_name`, tên Zalo đồng bộ ở `channel_contacts.display_name`), không so với tên gợi nhớ hay họ tên (chủ dự án chốt 25/12/2026).

## 3. Quyết định cho mỗi dòng

1. Ghép theo mã, SĐT, tên như import hiện nay (bước này chưa tra Zalo, vẫn dùng tên gợi nhớ). Ghép được → vào segment, không tra.
2. Dòng `not_found`, hoặc trùng tên nhiều khách (`name_many`), có SĐT hợp lệ → chờ tra. Dòng `name_many` tra xong mà không khớp ID thì **chờ nhân viên** nếu còn khách trùng tên có thể là họ, không ghép theo tên Zalo (chủ dự án chốt 25/12/2026); màn chờ hiện tối đa 10 khách trùng tên. **Không còn khách nào để gộp** (mọi khách trùng tên có Global ID khác, hoặc Zalo không trả tên và không ai khớp) thì **tự tạo khách mới** (chủ dự án chốt 26/12/2026: nhân viên chỉ xác nhận trường hợp cần gộp); riêng khi có từ 10 khách trùng tên trở lên thì vẫn chờ, vì danh sách đã bị cắt. Dòng lỗi (lặp trong file, mã và SĐT ra hai hồ sơ…) giữ nguyên lý do, không tra.
3. Sau khi tra, nhận khách cũ theo thứ tự (chủ dự án chốt 25/12/2026: **Global ID chính xác nhất**), dừng ở dòng đầu tiên đúng:

| # | Điều kiện | Xử lý |
| --- | --- | --- |
| 1 | Khách tìm được ở dòng 2 đến 4 đã có mã hoặc SĐT khác với file, hoặc Global ID và Zalo ID ra hai khách | Chờ nhân viên |
| 2 | **Global ID** tra ra đã thuộc khách cũ, trên bất kỳ Zalo nào của spa | Ghép, kể cả khi tên khác |
| 3 | **Zalo ID** đã thuộc khách cũ trên đúng tài khoản vừa tra | Ghép, kể cả khi tên khác |
| 4 | Không khớp ID; tên Zalo giống hệt đúng một khách cũ **chưa có** Global ID và chưa có Zalo ID trên tài khoản này | Ghép |
| 5 | Không khớp ID; tên Zalo giống từ hai khách như vậy | Chờ nhân viên |
| 6 | Còn lại (kể cả trùng tên với người có Global ID khác: chắc chắn là người khác) | Tạo khách mới |
| – | SĐT không có Zalo | Không tạo khách, ghi lý do, tải về được |

   Zalo ID không bao giờ được so giữa hai tài khoản (bất biến 5). Tên gợi nhớ không dùng ở bước này. Cùng ID mà khác tên Zalo thì vẫn ghép và ghi chú "tên Zalo đã đổi" để rà lại.

   **Mã khách khớp đúng một khách thì ghép ngay, không xét tên** (chủ dự án chốt 26/12/2026). Dòng chỉ khớp **SĐT mà tên khác** (`name_mismatch`; người nhà hay dùng chung số) thì nhân viên chọn sau khi ghép file xong: **Gộp vào khách này**, hoặc **Là người khác, tra Zalo** (dòng vào hàng chờ tra; kết quả trỏ về đúng khách vừa bị từ chối thì chờ nhân viên, không tự ghép; Zalo tra số đã gỡ thì không nhận).

4. Màn chờ nhân viên hiện cạnh nhau: họ tên, mã, SĐT trong file · tên Zalo vừa tra · tên gợi nhớ, họ tên, mã của khách cũ. Hai nút: **Gộp vào khách này**, **Khách mới**. Khi ID và SĐT ra nhiều khách thì hiện tất cả; gộp vào khách không giữ Global ID thì Zalo ở lại với khách đang giữ nó.

"Khách mới" khi Zalo ID đã thuộc khách cũ: một Zalo ID chỉ thuộc một hồ sơ, nên hồ sơ mới giữ tên, mã, SĐT nhưng **không** gửi được campaign qua Zalo đó.

## 4. Ghi dữ liệu

- Ghép: chỉ điền ô trống, không ghi đè (mục 5 của import ghép). Tên Zalo tra ra không bao giờ ghi đè họ tên hay tên gợi nhớ.
- Khách mới: họ tên, mã, SĐT từ file; Zalo ID gắn đúng tài khoản đã tra; audit `customer.created`. Không kích hoạt campaign "khách mới".
- Dòng chờ không lưu SĐT hay tên ngoài file gốc; vì tra lâu (1.000 dòng ≈ 40 giờ) file gốc được giữ thêm 7 ngày sau mỗi lượt tra, tối đa 30 ngày. File bị xóa thì dòng còn chờ thành "không tra được" và tên Zalo tra được cũng bị xóa.
- Tên Zalo và Global ID lấy ngay từ kết quả tra SĐT (`findUser`). Chỉ khi thiếu mới gọi `getUserInfo`, vì lệnh này giới hạn 10 phút một lần mỗi tài khoản. Không lấy được tên và không khớp ID thì chỉ chờ nhân viên khi còn khách có thể gộp, không thì tạo khách mới (mục 3).
- Segment nhận dần khách đã ghép/tạo; campaign gửi cho ai có trong segment lúc bắt đầu gửi.

## 5. Ghi chú và giới hạn

- Segment chọn tay tối đa 200 khách; danh sách upload dùng nguồn riêng `filter.importId`.
- Trần 30 lượt/giờ của gateway dùng chung với tra SĐT của nhân viên, thông báo lịch hẹn, mã đăng ký trên cùng Zalo; tra nền (campaign và danh sách, chung một nhịp) chỉ lấy tối đa 25.
- Dòng không có SĐT hoặc có lý do khác `not_found`, `name_many` chỉ được liệt kê.
- Chỉ người tải lên xem tiến độ và xác nhận dòng chờ (cần `customer.import`).
- Mã lỗi "SĐT không có Zalo" của Zalo chưa xác định, cần tài khoản thử.
