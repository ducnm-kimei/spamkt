# Upload danh sách khách vào segment

Trạng thái: **đã code, chưa merge** (quyết định 106 của `erd.md`) · Ngày: 2026-12-25 · Bất biến 1, 2, 5, 6, 7, 8 · Dựa trên `customer-import-match-spec.md` và `decisions/2026-12-25-campaign-audience-options.md`

## 1. Đã chốt (chủ dự án)

- Tra Zalo theo SĐT: tra nền 25 lượt/giờ **mỗi** tài khoản Zalo (25/12/2026; trước đó 30).
- Tra ra Zalo chưa có trong hệ thống: **tạo khách mới** (25/12/2026).
- Global ID là căn cứ chính xác nhất để nhận khách cũ (25/12/2026); tên không bao giờ quyết định (26/12/2026).
- Bằng chứng trỏ về hai khách: **chờ nhân viên** chọn gộp hoặc khách mới (25/12/2026).
- Không ghép chỉ vì trùng tên Zalo; việc tra SĐT mới là bằng chứng (24/12/2026).

## 2. Vì sao không so một tên

Đo chỉ đọc ngày 25/12/2026, Spa Ngọc Bích (9.947 khách có Zalo):

- Tên gợi nhớ khác tên Zalo ở 6.877 khách, giống ở 79 khách.
- Trong 1.433 khách đã có họ tên (phần lớn do import ghép đúng), tên Zalo giống hệt họ tên chỉ 281 (20%); tên gọi có trong tên Zalo 1.105 (77%); có trong tên gợi nhớ 1.413 (99%, cao một phần vì import ghép bằng chính tên này).

Tên tra ra là tên khách tự đặt trên Zalo, nên **không dùng tên để nhận khách** (chủ dự án chốt 26/12/2026, thay quyết định 25/12 về so tên Zalo).

## 3. Quyết định cho mỗi dòng

Chủ dự án chốt 26/12/2026: *SĐT hoặc mã trùng là ghép; chỉ trùng tên thì tra Zalo lấy Global ID, khớp khách trên hệ thống thì ghép, không khớp thì tạo mới.*

1. **SĐT hoặc mã khách** khớp đúng một khách → ghép ngay, không xét tên, không tra.
2. Dòng có SĐT mà không thấy ai, hoặc **chỉ trùng tên** (`not_found`, `name_many`, `name_only`, `name_conflict`, `name_duplicate_in_file`, và tên duy nhất `unique_name`) → chờ tra Zalo. Dòng lỗi khác (mã hoặc SĐT lặp trong file, mã của nhiều người, mã và SĐT ra hai hồ sơ) giữ nguyên lý do, không tra. Dòng không có SĐT thì không tra được: tên duy nhất vẫn ghép như import thường, còn lại chỉ được liệt kê.
3. Sau khi tra, dừng ở dòng đầu tiên đúng:

| # | Điều kiện | Xử lý |
| --- | --- | --- |
| 1 | Global ID, Zalo ID và SĐT ra hai khách khác nhau; hoặc khách đó đã khớp với một dòng khác của file | Chờ nhân viên |
| 2 | **Global ID** tra ra đã thuộc khách cũ, trên bất kỳ Zalo nào của spa | Ghép, kể cả khi tên, mã khác |
| 3 | **Zalo ID** đã thuộc khách cũ trên đúng tài khoản vừa tra | Ghép, kể cả khi tên, mã khác |
| 4 | SĐT vừa được lưu cho một khách trong lúc chờ | Ghép; không gắn thêm Zalo vừa tra nếu khách đã có Zalo khác trên tài khoản này |
| 5 | Còn lại, kể cả khi trùng tên với khách cũ hoặc Zalo không trả tên | Tạo khách mới |
| – | SĐT không có Zalo | Không tạo khách, ghi lý do, tải về được |

   Zalo ID không bao giờ được so giữa hai tài khoản (bất biến 5). Cùng ID mà khác tên Zalo thì vẫn ghép và ghi chú "tên Zalo đã đổi" để rà lại. Ghép chỉ điền ô trống: mã cũ của khách được giữ.

   **Mã chưa chắc là của khách** (`name_mismatch`: tên gợi nhớ có hai mã, `KH0600 Lan (con KH0592)`) mà tên cũng khác thì nhân viên chọn sau khi ghép file xong: **Gộp vào khách này**, hoặc **Là người khác, tra Zalo** (kết quả trỏ về đúng khách vừa bị từ chối thì chờ nhân viên, không tự ghép; Zalo tra số đã gỡ thì không nhận).

4. Màn chờ nhân viên hiện cạnh nhau: họ tên, mã, SĐT trong file · tên Zalo vừa tra · tên gợi nhớ, họ tên, mã của khách cũ. Hai nút: **Gộp vào khách này**, **Khách mới**. Khi ID và SĐT ra nhiều khách thì hiện tất cả; gộp vào khách không giữ Global ID thì Zalo ở lại với khách đang giữ nó.

"Khách mới" khi Zalo ID đã thuộc khách cũ: một Zalo ID chỉ thuộc một hồ sơ, nên hồ sơ mới giữ tên, mã, SĐT nhưng **không** gửi được campaign qua Zalo đó.

## 4. Ghi dữ liệu

- Ghép: chỉ điền ô trống, không ghi đè (mục 5 của import ghép). Tên Zalo tra ra không bao giờ ghi đè họ tên hay tên gợi nhớ.
- Khách mới: họ tên, mã, SĐT từ file; Zalo ID gắn đúng tài khoản đã tra; audit `customer.created`. Không kích hoạt campaign "khách mới".
- Dòng chờ không lưu SĐT hay tên ngoài file gốc; vì tra lâu (1.000 dòng ≈ 40 giờ) file gốc được giữ thêm 7 ngày sau mỗi lượt tra, tối đa 30 ngày. File bị xóa thì dòng còn chờ thành "không tra được" và tên Zalo tra được cũng bị xóa.
- Tên Zalo và Global ID lấy ngay từ kết quả tra SĐT (`findUser`). Chỉ khi thiếu mới gọi `getUserInfo`, vì lệnh này giới hạn 10 phút một lần mỗi tài khoản. Không lấy được tên và không khớp ID thì tạo khách mới (mục 3).
- Segment nhận dần khách đã ghép/tạo; campaign gửi một lần chọn segment đó cũng nhận dần (chủ dự án 26/12/2026): mỗi nhịp gửi thêm khách mới vào segment làm người nhận, tối đa 5.000 người mỗi campaign, mỗi khách một lần (hồ sơ gộp với người đã nhận thì bỏ qua), mọi quy tắc gửi giữ nguyên. Campaign chưa kết thúc khi `lookup_status` còn `waiting`/`running`; tạm dừng thì chạy lại mới thêm; đã kết thúc hoặc hủy thì không mở lại, nên dòng chờ người xác nhận sau đó không được gửi.

## 5. Ghi chú và giới hạn

- Segment chọn tay tối đa 200 khách; danh sách upload dùng nguồn riêng `filter.importId`.
- Trần 30 lượt/giờ của gateway dùng chung với tra SĐT của nhân viên, thông báo lịch hẹn, mã đăng ký trên cùng Zalo; tra nền (campaign và danh sách, chung một nhịp) chỉ lấy tối đa 25.
- Dòng không có SĐT hoặc có lý do ngoài mục 3.2 chỉ được liệt kê.
- Chỉ người tải lên xem tiến độ và xác nhận dòng chờ (cần `customer.import`).
- Mã lỗi "SĐT không có Zalo" của Zalo chưa xác định, cần tài khoản thử.
