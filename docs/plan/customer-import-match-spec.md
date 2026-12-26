# Import ghép khách theo mã, SĐT và tên

Trạng thái: **chủ dự án duyệt 24/12/2026** · Ngày: 2026-12-24 · Brief §7, bất biến 1, 2, 5, 6, 7, 8 · Mở rộng US-CUS-12 (`user-stories/CUS-customer.md`) và Q-66.

## 1. Mục tiêu

Spa có file khách (mã, tên, SĐT, địa chỉ…) và hệ thống có hồ sơ tạo từ Zalo (có Zalo ID, thường chưa có SĐT). Import ghép hai bên bằng dấu hiệu chắc chắn, điền thông tin vào hồ sơ có sẵn, rồi trả ra **danh sách đã ghép** và **danh sách chưa ghép kèm lý do**.

**Trong phạm vi:** ghép theo mã khách, SĐT và tên; điền ô trống; hai danh sách kết quả, xem trên màn hình và tải `.xlsx`.

**Ngoài phạm vi:** tra SĐT qua Zalo (`findUser`, vẫn cấm theo ADR 0001 và Q-66 (3a)); tạo hồ sơ mới từ dòng chưa ghép; gộp hồ sơ; gửi tin; hoàn tác cả lần import (dữ liệu đủ để làm sau, mục 6).

## 2. Hiện trạng

Luồng nhập khách S7 (`apps/api/src/modules/customer/import/`) đã có: tải `.xlsx`, xem trước, xác nhận, chạy nền theo lô 100 dòng, giới hạn 5.000 dòng / 5 MB, quyền `customer.import` phạm vi `all`. Luồng này **chỉ tạo hồ sơ mới**: SĐT đã có thì bỏ qua dòng, không có cột mã khách và địa chỉ, không đọc tên gợi nhớ Zalo. Dùng nó cho file này sẽ tạo hồ sơ trùng với hồ sơ Zalo đã có.

Thiết kế thêm **chế độ thứ hai** trên cùng luồng: `kind = 'create'` (như hiện nay, không đổi hành vi) và `kind = 'match'` (mới).

## 3. File nhập

File mẫu riêng cho chế độ ghép, tên file `mau-ghep-khach.xlsx`, dòng 1 là tiêu đề:

| Cột       | Bắt buộc    | Quy tắc                                                                                 |
| --------- | ----------- | --------------------------------------------------------------------------------------- |
| Mã KH     | Mã hoặc SĐT | Tối đa 50 ký tự; mã chứa SĐT bị từ chối (`customerCodeHasPhone`)                        |
| Họ tên    | Có          | Tối đa 200 ký tự                                                                        |
| SĐT       | Mã hoặc SĐT | Chuẩn hóa E.164; nhận số mất số 0 đầu (`835592000`) và có dấu phân cách (`327,636,651`) |
| Địa chỉ   | Không       | Theo giới hạn địa chỉ hiện có của hồ sơ                                                 |
| Ngày sinh | Không       | Như luồng hiện tại                                                                      |
| Giới tính | Không       | Như luồng hiện tại                                                                      |

- SĐT sai định dạng nhưng có mã: vẫn ghép theo mã, không điền SĐT, dòng có cảnh báo `phone_invalid`.
- Không có cột Zalo ID, dữ liệu da/sức khỏe hay opt-out (như US-CUS-12).
- Trình đọc hiện từ chối ô công thức. Spa phải dán **giá trị** vào file mẫu, bỏ dòng tiêu đề trang trí và cột `#N/A`.

## 4. Quy tắc ghép

### 4.1 Nguồn dấu hiệu của hồ sơ

- SĐT đã lưu (`customer_identities`, tra bằng `value_bidx`) và `customers.customer_code`.
- Mọi tên gợi nhớ `channel_contacts.alias_name` của tài khoản `active`, còn hiện diện và không bị loại trừ. **Phải nối qua `customer_identities` (`channel_account_id` + `zalo_uid`), không chỉ qua `channel_contacts.customer_id`**: người chưa kết bạn không có `customer_id`, bỏ sót họ làm số khách ghép được giảm từ 1.477 xuống 1.243 trên dữ liệu thật.
- Hồ sơ đã gộp tính theo `merged_into_id`. Uid không so giữa hai tài khoản (bất biến 5).

### 4.2 Chuẩn hóa

- **Mã:** 2–4 chữ cái + 3–6 chữ số, không phân biệt hoa thường, bỏ dấu cách/chấm/gạch và số 0 đầu khi so (`kh 0592` = `KH592`). Tiền tố phải giống nhau (`KH0592` ≠ `LB0592`). Mã không đúng dạng này chỉ khớp với `customer_code` giống hệt.
- **SĐT trong tên gợi nhớ:** di động Việt Nam 9 số sau số 0 hoặc 84, cho phép dấu cách, chấm, gạch.
- Chữ và số đứng cạnh nhau có thể là mã, SĐT, hoặc tên kèm năm sinh. Đoạn mơ hồ được ghi nhận theo **mọi** cách đọc, nên chỉ có thể làm import thận trọng hơn.
- **Từ xưng hô** ("anh Tuấn", "chị Hoa") không được tính là tên khách, trừ khi là từ cuối. Chữ cái của mã (`HA0592`) cũng không.
- **Mã khớp là đủ** (chủ dự án chốt 26/12/2026): mã khách khớp đúng một hồ sơ thì ghép, tên khác cũng ghép. Các mâu thuẫn khác (mã của nhiều người, mã và SĐT ra hai hồ sơ, mã lặp trong file) vẫn không ghép; khi tên gợi nhớ có hai mã (`KH0600 Lan (con KH0592)`), hoặc mã có thể là đầu một SĐT (`KH 0835 550 001`) hay tên kèm năm sinh (`Ha 1985`), thì vẫn xét tên.
- **Chỉ khớp SĐT** thì tên phải khớp. Họ tên từ hai chữ trùng nguyên vẹn luôn tính là khớp, bỏ qua ghi chú trong ngoặc ở cuối (`Lê Uyên Thử (con chị Lan)`), trừ khi trong ngoặc có số hoặc có chữ sau ngoặc.
- **Tên khớp:** bỏ dấu, chữ thường; **từ cuối của họ tên** trong file phải là một từ trong tên gợi nhớ sau khi bỏ mã và SĐT. Hồ sơ không có tên gợi nhớ thì so với `full_name`; không có cả hai thì so với `display_name`.

### 4.3 Quyết định cho mỗi dòng

Xét theo thứ tự, dừng ở dòng đầu tiên đúng. "Hồ sơ theo SĐT" và "hồ sơ theo mã" là tập hồ sơ có dấu hiệu tương ứng.

| #   | Điều kiện                                       | Kết quả                                             |
| --- | ----------------------------------------------- | --------------------------------------------------- |
| 1   | Dòng thiếu tên, hoặc thiếu cả mã lẫn SĐT hợp lệ | Chưa ghép: `row_invalid`                            |
| 2   | Mã hoặc SĐT lặp lại trong file                  | Chưa ghép: `duplicate_in_file` (mọi dòng liên quan) |
| 3   | SĐT có ở nhiều hồ sơ                            | Chưa ghép: `phone_many`                             |
| 4   | Theo SĐT ra một hồ sơ, theo mã ra hồ sơ khác    | Chưa ghép: `code_phone_conflict`                    |
| 5   | Theo SĐT ra một hồ sơ, tên khớp                 | **Ghép** (`phone_name`)                             |
| 6   | Theo SĐT ra một hồ sơ, tên không khớp           | Có đúng mã thì **ghép**, không thì `name_mismatch`  |
| 7   | Mã có ở nhiều hồ sơ                             | Chưa ghép: `code_many`                              |
| 8   | Theo mã ra một hồ sơ, tên gì cũng được          | **Ghép** (`code_name`)                              |
| 9   | "Mã" không chắc là của khách, tên không khớp     | Chưa ghép: `name_mismatch`                          |
| 10  | Không ra hồ sơ nào theo mã và SĐT               | Xét theo tên, mục 4.3a                              |

Hai dòng cùng ra một hồ sơ (bằng mã, SĐT hay tên) thì cả hai thành `customer_claimed_twice`.

### 4.3a Ghép theo tên duy nhất

Chủ dự án chốt 24/12/2026: tự ghép theo tên khi và chỉ khi hệ thống có duy nhất một khách mang tên đó **và hồ sơ đó chưa có mã**. Bước này chạy **sau khi** mọi dòng đã xét xong mã và SĐT.

- "Tên của hồ sơ" gồm tên gợi nhớ (đã bỏ mã, SĐT) và `full_name`. `display_name` do người dùng Zalo tự đặt, và `full_name` của khách tự đăng ký trên app (`customer_app`, kể cả đã gộp vào), nên chỉ được đếm trùng tên và gợi ý (`name_only`), không tự ghép: nếu không, người lạ đặt tên trùng khách sẽ nhận dữ liệu của khách đó (review bảo mật 24/12/2026, chọn phương án an toàn). So **cả họ tên**, từ 2 đến 8 từ, bỏ từ xưng hô ở đầu.
- Đếm số hồ sơ cùng tên trên **toàn bộ khách của tenant**, không phân biệt dấu, kể cả hồ sơ đã ghép ở bước trước. Hồ sơ có tên **chứa** họ tên đó cũng được đếm ("K0592 Nguyễn Thị Nga vip"), nhưng chỉ ghép khi tên giống hệt.

| #   | Điều kiện                                                                                                               | Kết quả                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 1   | Không hồ sơ nào cùng tên                                                                                                | Chưa ghép: `not_found`                      |
| 2   | Từ hai hồ sơ cùng tên                                                                                                   | Chưa ghép: `name_many`                      |
| 3   | Tên đó lặp lại trong file                                                                                               | Chưa ghép: `name_duplicate_in_file`         |
| 4   | Hồ sơ duy nhất **đã có mã**, hoặc có SĐT khác với dòng trong file                                                       | Chưa ghép: `name_conflict`, kèm hồ sơ gợi ý |
| 5   | Hồ sơ đã ghép với dòng khác, tên chỉ giống khi bỏ dấu, hoặc tên trong file không rõ là một người (`Nga 2`, `Hoa - Lan`) | Chưa ghép: `name_only`, kèm hồ sơ gợi ý     |
| 6   | Còn lại: đúng một hồ sơ, tên giống cả dấu                                                                               | **Ghép** (`unique_name`)                    |

"Chưa có mã" nghĩa là `customer_code` trống (cả ở các hồ sơ đã gộp vào nó) **và** mọi tên gợi nhớ (cùng `full_name`) của hồ sơ không có chữ số nào (trừ SĐT viết liền, đủ đầu 0/84), vì chữ số đó có thể là mã viết theo dạng lạ. Khi nghi ngờ thì coi là đã có mã. Phần chặn SĐT khác do thiết kế thêm: SĐT khác cũng là dấu hiệu của người khác.

### 4.4 Kết quả mô phỏng

Mô phỏng chỉ đọc trên 3.213 dòng của một spa, ngày 24/12/2026:

| Kết quả                               | Số dòng         |
| ------------------------------------- | --------------- |
| **Đã ghép**                           | **1.512 (47%)** |
| – mã + tên                            | 1.320           |
| – SĐT + tên                           | 157             |
| – tên duy nhất, hồ sơ chưa có mã      | 35              |
| **Chưa ghép**                         | **1.701**       |
| – không tìm thấy                      | 928             |
| – nhiều hồ sơ cùng tên                | 406             |
| – tên duy nhất nhưng mã hoặc SĐT khác | 108             |
| – tên lặp trong file                  | 88              |
| – mã hoặc SĐT lặp trong file          | 57              |
| – mã hoặc SĐT khớp nhưng tên khác     | 53              |
| – mã ở nhiều hồ sơ                    | 42              |
| – chỉ trùng tên, có gợi ý             | 11              |
| – mã và SĐT ra hai hồ sơ              | 8               |

Trong 108 dòng "mã hoặc SĐT khác": 57 dòng mang mã của nhóm khác (`LB`, `TN` so với `KH`), 40 dòng mang mã khác cùng nhóm hoặc viết lạ, 11 dòng mang SĐT khác. Trong file, 887/3.213 dòng có họ tên trùng với ít nhất một dòng khác.

### 4.5 Chặn chung

Mọi cách ghép đều bị từ chối khi mã hoặc SĐT của dòng **có thể** đang nằm ở khách khác. Các cách đọc lỏng dưới đây chỉ để chặn, không bao giờ là bằng chứng ghép:

- **Mã:** so theo **phần số** (bỏ số 0 đầu, nối số viết tách như `KH05 92`) đứng sau cùng chữ cái, bất kể dấu ngăn: `KH - 0592`, `KH0592-2`, `ngakh0592`. Riêng ghép theo tên thì chặn cả khi số đứng một mình hoặc sau chữ bất kỳ (`mã 0592`), trừ khi chữ đó là tiền tố của nhóm mã khác trong file (`LB0592` so với `KH0592`).
- **Trùng tên:** so chuỗi chữ cái đã bỏ dấu và khoảng trắng, cả trong hệ thống lẫn trong file: `NGUYỄNTHỊ NGA`, `Nguyễn Thị Ngavip`. Chữ dính thêm mà tạo thành tên khác (`Nga` và `Ngân`) thì không tính.
- **Người thân, người giới thiệu:** tên khớp chỉ khi mọi từ đứng **trước** tên gọi là ghi chú, một từ xưng hô, rồi phần còn lại của họ tên trong file. "ox Hoa", "em chị Hoa", "Hoa gt KH0592 Lan" vì vậy không xác nhận ai. Tên trong file có hai người ("Hoa vợ Tuấn") cũng không.
- **Thời gian:** mỗi mã và mỗi tên chỉ cần biết tối đa hai người đang giữ; tìm trùng tên bằng một lượt quét cho mỗi độ dài tên, không nhân với số dòng.

## 5. Ghi vào hồ sơ

Chỉ điền ô đang trống, **không ghi đè**:

| Trường                                                | Ghi khi                                           |
| ----------------------------------------------------- | ------------------------------------------------- |
| `customer_code`, `full_name`, `address`, `birth_date` | đang `NULL`                                       |
| `gender`                                              | đang `unknown`                                    |
| SĐT                                                   | hồ sơ chưa có SĐT nào và số chưa thuộc khách khác |

- Ô đã có giá trị khác file: giữ nguyên, ghi tên trường vào `kept_fields` để báo trong danh sách đã ghép.
- Không sửa `nickname` (đồng bộ từ Zalo), `source`, nhãn, hạng, giai đoạn.
- SĐT ghi qua cùng khóa `lockProfilePhone` với luồng Zalo. Số đã thuộc khách khác thì không điền SĐT và ghi cảnh báo `phone_taken`; **không gộp hồ sơ**.
- Mỗi hồ sơ được sửa tăng `version` và ghi audit `customer.updated` cùng transaction, chỉ chứa tên trường, không chứa giá trị.
- Giữ nguyên cờ `provisional`: khách vừa được điền không thành "khách mới" với campaign. Chỉ xem trước thì không cản tự gộp hồ sơ tạm; đã điền dữ liệu thì để nhân viên quyết định gộp.
- Import không phát sự kiện "khách mới", không kích hoạt campaign, không tạo hội thoại.

## 6. Dữ liệu

`customer_imports` thêm `kind text NOT NULL DEFAULT 'create'` (`create` | `match`). Số đã ghép và chưa ghép đếm từ `customer_import_rows`, không lưu cột riêng (migration 0143).

Bảng mới `customer_import_rows` (RLS `ENABLE` + `FORCE`, policy theo tenant, cùng migration):

| Cột                                    | Ghi chú                                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `tenant_id`, `import_id`, `row_number` | khóa chính; FK tới `customer_imports`                                                                                |
| `outcome`                              | `matched` \| `unmatched`                                                                                             |
| `reason`                               | mã ở mục 4.3 và 4.3a, thêm `changed` (mục 7)                                                                         |
| `customer_id`                          | hồ sơ đã ghép; FK `(tenant_id, customer_id)`                                                                         |
| `matched_by`                           | `code_name` \| `phone_name` \| `unique_name`, null khi chưa ghép                                                     |
| `hint_customer_id`                     | hồ sơ gợi ý của `name_only`, `name_conflict`                                                                         |
| `filled_fields`, `kept_fields`         | mảng **tên** trường, không có giá trị                                                                                |
| `warning`                              | `phone_invalid`, `field_invalid` (địa chỉ, ngày sinh hoặc giới tính sai: chỉ bỏ giá trị đó), `phone_taken` hoặc null |
| `applied_at`                           | null khi mới xem trước                                                                                               |

- Bảng **không lưu tên, SĐT, mã hay địa chỉ**; nội dung đó đọc lại từ file gốc, vốn bị xóa sau 7 ngày.
- `spa_app`: `SELECT`, `INSERT`, `UPDATE` đúng các cột kết quả; không `DELETE`. Các role khác không có quyền.
- `filled_fields` đủ để làm tính năng hoàn tác sau này. Cập nhật `erd.md` §2 và catalog gate.

## 7. Luồng xử lý

1. **Tải file:** kiểm quyền và file như hiện nay, chạy quy tắc mục 4, ghi các dòng dự kiến. Chưa sửa khách nào.
2. **Xem trước:** số đã ghép, số chưa ghép theo từng lý do, và xem được cả hai danh sách đầy đủ, tải được trước khi xác nhận.
3. **Xác nhận:** job `customer.import` chạy theo lô 100 dòng. Mỗi dòng khóa hồ sơ và **kiểm lại** dấu hiệu; hồ sơ đã đổi hoặc bị gộp từ lúc xem trước thì thành chưa ghép, lý do `changed`. Job không ghép thêm dòng nào ngoài bản xem trước.
   Cả file được quyết định lại một lần khi job bắt đầu; mỗi lô so lại hồ sơ và chủ SĐT của lô dưới khóa, có khác thì quyết định lại cả file. Khách **khác** mới mang cùng tên hoặc mã trong lúc job đang chạy (khoảng một phút) không được xét.
4. **Kết quả:** hai danh sách ở mục 8.

Chạy lại job không ghi hai lần: tiến độ và `applied_at` nằm trong cùng transaction với phần sửa hồ sơ. Giữ giới hạn hiện có (một import chạy mỗi tenant, 3 lần xác nhận/ngày); file trên 5.000 dòng phải tách.

## 8. Danh sách kết quả

Màn kết quả có hai thẻ, phân trang 50 dòng, và nút tải `.xlsx` cho từng danh sách:

- **Đã ghép:** dòng trong file, mã, tên trong file, tên gợi nhớ Zalo, ghép theo gì, trường đã điền, trường giữ nguyên, cảnh báo, link mở hồ sơ. Lọc được theo cách ghép, để rà riêng các ca ghép bằng tên.
- **Chưa ghép:** dòng, mã, tên, SĐT, lý do bằng tiếng Việt, hồ sơ gợi ý nếu có. Lọc được theo lý do. File tải về **giữ nguyên các cột của file mẫu** và thêm cột "Lý do" ở cuối, để spa sửa rồi nhập lại; trình đọc bỏ qua cột này.

| Lý do                      | Chữ hiển thị                                      |
| -------------------------- | ------------------------------------------------- |
| `not_found`                | Không tìm thấy mã hoặc SĐT này trong tên Zalo     |
| `name_many`                | Nhiều khách trên hệ thống cùng tên này            |
| `name_duplicate_in_file`   | Tên bị lặp trong file                             |
| `name_conflict`            | Trùng tên nhưng hồ sơ đã có mã khác hoặc SĐT khác |
| `name_only`                | Chỉ trùng tên, cần kiểm tra                       |
| `name_mismatch`            | Mã hoặc SĐT khớp nhưng tên khác                   |
| `code_many` / `phone_many` | Nhiều hồ sơ cùng mã / cùng SĐT                    |
| `code_phone_conflict`      | Mã và SĐT thuộc hai hồ sơ khác nhau               |
| `duplicate_in_file`        | Mã hoặc SĐT bị lặp trong file                     |
| `customer_claimed_twice`   | Hai dòng cùng khớp một hồ sơ                      |
| `row_invalid`              | Thiếu tên, hoặc thiếu cả mã và SĐT                |
| `changed`                  | Hồ sơ đã thay đổi sau khi xem trước               |

API, đều cần `customer.import` phạm vi `all`, chỉ người tạo import xem được, ngoài ra 404:

| API                                                                             | Việc                        |
| ------------------------------------------------------------------------------- | --------------------------- |
| `GET /api/customers/match-imports/template`                                     | File mẫu                    |
| `POST /api/customers/match-imports`                                             | Tải file, xem trước         |
| `GET /api/customers/match-imports/:id`                                          | Trạng thái, tiến độ, số đếm |
| `POST /api/customers/match-imports/:id/confirm`                                 | Bắt đầu điền hồ sơ          |
| `GET /api/customers/match-imports/:id/rows?outcome=&reason=&matchedBy=&cursor=` | Danh sách trên màn hình     |
| `GET /api/customers/match-imports/:id/rows/download?outcome=`                   | Tải `.xlsx`, `no-store`     |

- SĐT trên màn hình luôn che; trong file đã ghép che nếu thiếu `customer.phone.full`. Tên khách trên hệ thống chỉ hiện khi có `customer.view` phạm vi `all`. File chưa ghép trả đúng SĐT người dùng đã tải lên.
- Ô chữ trong file tải về ghi kiểu text để chống công thức độc (như US-CUS-13). Mỗi lần tải ghi audit `customer.import_downloaded` (mã import, danh sách nào, số dòng).
- Sau 7 ngày file gốc bị xóa: vẫn xem được số lượng, lý do và hồ sơ đã ghép; tên, SĐT của dòng chưa ghép không còn, nút tải bị khóa.

## 9. Kiểm thử bắt buộc

- **Hàm ghép thuần:** mỗi dòng của bảng 4.3 và 4.3a ít nhất một ca; thứ tự ưu tiên; `KH0592`/`kh 592`; `KH` khác `LB`; tên có/không dấu; SĐT mất số 0. Dữ liệu test là tên và số giả.
- **Người chưa kết bạn** (`channel_contacts.customer_id` null) vẫn ghép được.
- **Không ghi đè** từng trường ở mục 5; SĐT thuộc khách khác không bị chuyển hay gộp.
- **Job:** chạy lại không ghi hai lần; hồ sơ đổi hoặc gộp giữa xem trước và xác nhận → `changed`; mất quyền giữa chừng → dừng.
- **Cách ly:** 4 ca phân quyền; tenant khác và người khác tạo → 404; test âm quyền cột của `customer_import_rows`.
- **Bảo mật:** log, audit và bảng kết quả không chứa tên, SĐT, mã, địa chỉ; chống công thức khi tải file.
- **Hồi quy:** `kind = create` giữ nguyên hành vi; không gọi `findUser`.

## 10. Chia việc

| #   | Việc                                                   | Phụ thuộc |
| --- | ------------------------------------------------------ | --------- |
| 1   | Hàm ghép thuần + hợp đồng `packages/shared` + file mẫu | —         |
| 2   | Migration, quyền, `erd.md`                             | —         |
| 3   | API xem trước                                          | 1, 2      |
| 4   | Job ghép và điền hồ sơ, audit                          | 3         |
| 5   | API danh sách và tải `.xlsx`                           | 4         |
| 6   | Giao diện: chọn chế độ, xem trước, hai danh sách       | 5         |

## 11. Đã chốt (chủ dự án, 24/12/2026)

1. Chế độ `match` điền ô trống, không ghi đè (Q-66 (2b)); chế độ `create` giữ (2a).
2. Ghép theo tên chỉ khi tên là duy nhất trên hệ thống và hồ sơ chưa có mã (mục 4.3a).
3. Dòng chưa ghép chỉ được liệt kê, không tạo hồ sơ mới.
