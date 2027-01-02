# Gọi thoại trong app (bản nháp, 02/01/2027)

Khách gọi nhân viên ngay trên nền web này (PWA), qua internet. **Không gọi qua Zalo, không gọi qua SIM/mạng điện thoại**; SĐT chỉ dùng để đăng nhập. App mobile làm sau, thiết kế chừa sẵn chỗ (mục 4a). Tính năng này **nằm ngoài brief** (chủ dự án yêu cầu thêm); task ở [tasks/S36.md](tasks/S36.md), chưa có code ứng dụng trên `dev`. Bộ thử giai đoạn 0 và code làm dở: nhánh cục bộ `feat/in-app-calling`.

## 1. Đã chốt

- Khách và nhân viên cài shortcut PWA. Chỉ thoại. LiveKit tự host. Chạy trên server đang triển khai cho khách dùng; nhân viên nhận cuộc bằng app shortcut trên điện thoại.
- Khách đăng nhập bằng SĐT theo cơ chế cổng khách sẵn có.
- 2–3 nhân viên nghe, xếp lượt FIFO: đổ chuông mọi nhân viên rảnh, người nhận đầu tiên thắng.
- Đổ chuông 30 giây; khách chờ tối đa 5 phút, hàng đợi tối đa 10 người, quá thì hẹn gọi lại.

- Nhân viên cũng gọi được khách, bằng nút trong khung chat Inbox (hội thoại 1-1, cần `call.answer` và `chat.send` trên hội thoại đó). Khách chỉ nhận được khi có tài khoản và đang mở app.
- Nút gọi của khách nổi ở góc phải dưới app khách.

## 2. Chốt thêm ngày 02/01/2027

- Quyền `call.answer` cấp được trong cài đặt quyền; phạm vi `branch` hoặc `all` (Chủ sở hữu `all`, Quản lý `branch`).
- Không ghi âm.
- Hàng đợi riêng theo cơ sở. Khách chọn cơ sở khi gọi nếu spa có nhiều cơ sở (Q-112).
- Thông báo khi đóng app: tính sau khi nghe gọi đã chạy.
- "Rảnh" = đã bật "đang trực" và không ở trong cuộc khác. Không ưu tiên khách, khách không chọn nhân viên.

Mặc định, chưa xác nhận bởi chủ dự án (S36-05):

- Nhân viên tự bật và tắt trực; trực tự hết sau 12 giờ kể từ lần bật gần nhất, và áp dụng cho mọi cơ sở mà `call.answer` của người đó phủ.
- Không ai trực thì khách vẫn vào hàng chờ.
- Chỉ hẹn gọi lại khi khách đã chờ đủ 5 phút hoặc hàng đã đầy. Cuộc đổ chuông 30 giây không ai nghe là cuộc nhỡ (`missed`), không thành cuộc hẹn.
- Gọi lại chỉ cần `call.answer`, không cần `chat.send`.
- Giới hạn 10 chỉ đếm khách đang chờ, không đếm cuộc đang đổ chuông hay đang nói.

## 3. Hiện trạng mã ảnh hưởng tới thiết kế

- Khách không kết nối được Socket.IO; cookie `spa_portal` chỉ có path `/api/portal`.
- SĐT của khách không được xác minh bằng SIM (mã qua Zalo hoặc nhân viên cấp). Định danh người gọi bằng `customerId` của phiên.
- Web Push chỉ bật khi `NODE_ENV=development`. Nếu server triển khai chạy chế độ production thì phải bật thêm.
- Đường push hiện có áp cooldown 60 giây, giờ yên lặng và trần mỗi user: không dùng cho chuông gọi được.
- Caddy/Cloudflare Tunnel không chuyển UDP: âm thanh của LiveKit cần cổng riêng tới được từ điện thoại.

## 4. Thiết kế

- **Trạng thái ở DB**, bảng `calls` có `tenant_id` + RLS (migration số kế tiếp lúc làm): `waiting → ringing → active → ended`, hoặc `missed` / `rejected` / `cancelled` / `callback`; cột `direction` là `inbound` hoặc `outbound`. Pub/sub có thể rớt sự kiện nên trạng thái và hàng đợi nằm ở DB.
- **Nhận cuộc:** `UPDATE … WHERE id = ? AND status = 'ringing'`; không đổi được dòng nào nghĩa là người khác đã nhận.
- **Hết giờ** (30 giây, 5 phút): job BullMQ trễ, kiểm lại trạng thái trước khi đổi.
- **Khách:** REST dưới `/api/portal/calls`, hỏi trạng thái định kỳ 2 giây (không mở socket cho khách ở bản đầu).
- **Nhân viên:** sự kiện Socket.IO chỉ tới người có `call.answer` ở cơ sở của cuộc gọi; SĐT che theo quyền.
- **LiveKit:** `api` cấp token ngắn hạn, mỗi cuộc một phòng có tiền tố tenant; khóa nằm trong secret file.
- **Push (hoãn):** đường riêng, TTL ≤ 30 giây, có thông báo thay thế khi cuộc đã được nhận hoặc đã tắt; không chứa SĐT.

## 4a. Chỗ chừa cho app mobile (chưa làm bây giờ)

- Luật xếp lượt, nhận cuộc, hết giờ nằm hết ở `api`; web chỉ hiển thị và nối âm thanh. App gọi cùng API.
- API cuộc gọi không dựa vào thứ chỉ trình duyệt có. Hiện phiên khách là cookie `spa_portal`; app sẽ cần thêm cách xác thực bằng token, logic cuộc gọi không đổi.
- Báo cuộc gọi đến đi qua một interface theo loại thiết bị: bây giờ chỉ có Web Push, sau này thêm FCM/APNs (kể cả VoIP push để đổ chuông như cuộc gọi thật).
- LiveKit có SDK React Native, nên app vào cùng phòng với web.
- Kiểu dữ liệu và schema của cuộc gọi đặt ở `packages/shared` để app dùng lại.

## 5. Giai đoạn

| GĐ | Nội dung | Xong khi |
|---|---|---|
| 0 | LiveKit trong compose dev (profile tùy chọn), HTTPS + đường UDP tới điện thoại | Hai điện thoại thật nghe được nhau trong một phòng thử |
| 1 | Gọi 1-1: bảng `calls`, quyền, API, giao diện gọi/nghe | Khách gọi, nhân viên đang mở app nghe được |
| 2 | Xếp lượt, đổ chuông nhiều người, hẹn gọi lại | Test đủ: hai người cùng nhận, hết 30 giây, hết 5 phút, khách thứ 11 |
| 3 | Web Push + danh sách cuộc nhỡ | Đổ chuông khi nhân viên đóng app |
| 4 | Vận hành: log, giới hạn gọi theo khách, TURN | |

## 6. Rủi ro phải thử trên máy thật ở giai đoạn 0

- iPhone: PWA không có chuông liên tục như cuộc gọi thường, chỉ một thông báo (iOS ≥ 16.4).
- iPhone: khóa máy hoặc chuyển app có thể làm ngắt micro; cần đo trước khi làm tiếp.
- Mạng 4G chặn UDP: cần TURN/TLS.

## 7. Đường truyền âm thanh

Server triển khai là máy đặt sau router, ra internet qua Cloudflare Tunnel (chủ dự án xác nhận 02/01/2027). Tunnel chở được trang web và tín hiệu, không chở được âm thanh. Đã chọn **(a)** ngày 02/01/2027; dự phòng là (c), chủ dự án có thể mở public IP. Các cách đã xét:

- (a) Cloudflare Realtime TURN chuyển tiếp: không mở cổng, không thuê máy. **Chưa kiểm chứng** với LiveKit tự host sau NAT; âm thanh (đã mã hóa) có thể đi ra ngoài Việt Nam.
- (b) VPS tại Việt Nam chạy LiveKit hoặc TURN.
- (c) Mở cổng trên router, chỉ được khi có IP công khai (không bị CGNAT).

Còn cần kiểm: server chạy `NODE_ENV` nào (Web Push hiện chỉ bật ở development).

**Kết quả thử (02/01/2027):** chủ dự án thử qua `call-dev.spa-co.shop` (máy dev, Cloudflare TURN) và báo nghe, nói ổn. Chưa ghi nhận: dòng đường truyền/độ trễ, thử bằng 4G, iPhone khi khóa máy hoặc chuyển app (mục 6).

**Cách bật trên server và dự phòng public IP:** [`deploy/server/README.md`, mục "Gọi thoại trong app (LiveKit)"](../../deploy/server/README.md#gọi-thoại-trong-app-livekit).
