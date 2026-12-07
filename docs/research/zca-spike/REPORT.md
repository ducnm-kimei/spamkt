# Báo cáo spike zca-js (kế thừa từ workshopman-crm)

Nguồn: dự án workshopman-crm, `src/zalo-session/README.md` + `docs/plan/adr/0007-zalo-session-worker.md`, commit `5d99432` (08/10/2026). Spike chạy với **tài khoản Zalo thật dùng để thử nghiệm**, zca-js **2.2.0**, Node.js 24. Chép nguyên kết quả về spamkt ngày 17/10/2026 để không phải làm lại PoC kỹ thuật.

Quyết định rút ra cho spamkt: `docs/plan/adr/0001-zalo-gateway-zca.md`. Quy tắc bắt buộc khi code: skill `zalo-channel`.

## Thư mục này

| File | Nội dung |
| --- | --- |
| `src/main.ts` | Code spike đã vá 3 lỗi (một tiến trình = một tài khoản, trang dev + API cục bộ). **Code tham khảo, không build, không chạy trong CI.** Task S0-10 chuyển logic này vào `apps/zalo-gateway`. |
| `package.json`, `package-lock.json` | zca-js ghim `2.2.0`; chạy `node src/main.ts` (Node ≥ 24, chạy TypeScript trực tiếp). |
| `Dockerfile` | Image spike gốc (build context là thư mục này). |

Trong workshopman-crm spike chạy bằng `make zalo-spike` (trang `http://127.0.0.1:58080`, quét QR), phiên lưu ở volume `/data/credentials.json` (quyền 600, **tương đương mật khẩu tài khoản**), sự kiện ghi `/data/events.jsonl`. Giới hạn bảo vệ tài khoản: gửi ≤ 20 tin/giờ, cách nhau ≥ 5 giây; tra SĐT ≤ 10 lần/giờ.

> Chỉ dùng tài khoản Zalo thử nghiệm. Khi phiên đang chạy, **không mở Zalo Web** bằng tài khoản đó (Zalo chỉ cho một phiên web, mở thêm sẽ đá phiên ra với mã `3000`/`3003`). App Zalo trên điện thoại vẫn dùng bình thường.

## Ý nghĩa với spamkt

| Mục spike | Ảnh hưởng tới spamkt |
| --- | --- |
| 2, 3 — nhận mọi loại tin, đồng bộ tin trả lời từ điện thoại | Đáp ứng "không mất tin" và "tin gửi từ điện thoại Zalo của spa" (brief §6). Thời gian phản hồi của tin trả lời từ điện thoại chỉ đo được **theo tài khoản**, không theo nhân viên (Zalo không cho biết ai gõ) → báo cáo theo nhân viên (§1) chỉ tính tin gửi trong hệ thống |
| 2 — media trên CDN Zalo công khai | Worker tải ngay về S3 `tenants/<id>/media/…`; không trả link CDN Zalo cho trình duyệt |
| 4 — người lạ không có SĐT | Khách nhắn lần đầu chưa kết bạn được tạo hồ sơ chỉ có Zalo ID; SĐT bổ sung khi khách điền form đặt lịch hoặc nhân viên nhập (brief §7 gộp theo SĐT / Zalo ID) |
| 5 — echo tới trước `msgId` | Ghép tin gửi đi theo `external_message_id` theo cả hai thứ tự |
| 6 — `findUser` theo SĐT | Dùng cho campaign tới khách chưa kết bạn có SĐT (brief §10) — **từng khách, có hạn mức**, không quét hàng loạt khi import Excel |
| 7 — `uid` giữa 2 tài khoản (**chưa kiểm**) | Quan trọng hơn ở spamkt vì chuỗi spa có nhiều cơ sở, mỗi cơ sở 1 Zalo: cùng một khách nhắn 2 cơ sở. Cho tới khi kiểm, Zalo ID luôn lưu kèm `channel_account_id` và chỉ gộp theo Zalo ID **trong cùng tài khoản** (`open-questions.md` Q-07) |
| 8 — lấy bù sau mất mạng | Đáp ứng "bù tin sau khi kết nối lại"; chỉ có lịch sử **từ lúc kết nối** hệ thống |
| 11 — tốc độ gửi an toàn (**chưa đo**) | Mặc định thận trọng 20 tin/giờ, cách ≥ 5 giây; con số thật (cả cho khách chưa kết bạn) đo trong PoC với spa (Q-01) |

## Danh sách kiểm chứng

Kết quả ghi ở bảng sau. Khi nâng cấp zca-js phải chạy lại danh sách này ("Ảnh hưởng" dẫn chiếu story của workshopman-crm).

| # | Kiểm chứng | Cách làm | Ảnh hưởng |
| --- | --- | --- | --- |
| 1 | Đăng nhập QR, giữ phiên qua đêm, khởi động lại không cần QR | Quét QR → `docker compose --profile zalo restart zalo-session` → để chạy 24h | US-CH-04, US-CH-05 |
| 2 | Nhận tin **bạn bè** và **người lạ**: văn bản, ảnh, tệp, giọng nói, video, sticker, link | Nhắn từ 2 tài khoản khác (1 đã kết bạn, 1 chưa); ghi lại từng `msgType` và dạng `content` | US-INB-02, bảng `msgType` |
| 3 | **Chat với người lạ trên điện thoại**: CRM nhận cả hai chiều? | Người lạ nhắn → trả lời bằng app điện thoại → xem sự kiện `origin: other_device` | US-INB-15 |
| 4 | `getUserInfo`: bạn bè và người lạ trả về những trường nào (SĐT, ngày sinh, giới tính) | Nút getUserInfo với uid của từng người | Pipeline định danh (IDN) |
| 5 | Gửi tin cho bạn bè và cho người lạ (người lạ đặt các cài đặt riêng tư khác nhau) | Form "Gửi tin" | US-APT-10, Q-19 |
| 6 | `findUser` theo SĐT; gửi và nhận lời mời kết bạn (`friend_event`) | Nút findUser; kết bạn bằng điện thoại | US-CH-09 |
| 7 | Cùng một người nhắn tới **2 tài khoản** của phòng khám: `uid` có giống nhau không | Cần 2 tài khoản thử nghiệm (chạy 2 lượt, hoặc 2 container) | Bất biến 4, US-IDN-03 |
| 8 | Ngắt mạng 30 phút rồi nối lại: lấy bù được bao nhiêu tin | Tắt mạng của container, khách nhắn, bật lại, bấm "Lấy tin cũ" | US-CH-05 |
| 9 | Mở Zalo PC / Zalo Web song song: spike có bị đá không | Đăng nhập Zalo PC, rồi Zalo Web | Quy định vận hành |
| 10 | Thu hồi tin, thả cảm xúc, đã xem (`undo`, `reaction`, `seen_messages`) | Thao tác trên điện thoại | US-INB-16 |
| 11 | Tốc độ gửi an toàn | Tăng dần (chỉ với bạn bè thử nghiệm), dừng ngay khi có dấu hiệu bị chặn | US-CH-06, giới hạn mặc định |

## Kết quả

| # | Ngày | Kết quả | Ghi chú |
| --- | --- | --- | --- |
| 1 | 2026-10-08 | ✅ | QR OK; vào lại bằng phiên đã lưu ~0,5 giây; phiên vẫn hợp lệ sau ~9 giờ. Listener bị Zalo đóng mã `1006` **khá thường xuyên** (sau ~7 giờ, rồi sau ~35 phút) và thư viện không tự nối lại. Đã sửa và **kiểm chứng thật** lúc 09:04: đóng bất thường → thoát → Docker khởi động lại → kết nối lại sau 11 giây, không cần QR. Thêm: mỗi lần kết nối tự gọi lấy bù tin |
| 2 | 2026-10-08 | ✅ | Bạn bè và **người lạ** đều về CRM với `origin: customer`, độ trễ < 0,2 giây. `msgType`: văn bản `webchat`, sticker `chat.sticker` (`{id, catId, type}`), ảnh `chat.photo`, video `chat.video.msg`, tệp `share.file` (`title` = tên tệp; `params`: `fileExt`, `fileSize`, `checksum`, `checksumSha`), giọng nói `chat.voice` (`params`: `duration`, `fileSize`, `m4a`, `waveformSamples`; tệp AAC). Ảnh, video, tệp, giọng nói có `href` trên CDN Zalo (`*.zdn.vn`, `*.dlmd.me`), **tải được không cần đăng nhập** (ảnh 55 KB, video 21,9 MB, PDF 357 KB, voice 55 KB) → worker phải tải về object storage ngay, vì link công khai và có thể hết hạn |
| 3 | 2026-10-08 | ✅ | **Trả lời người lạ trên app điện thoại → CRM nhận đủ:** ảnh (`chat.photo`, có `href`) và văn bản (`webchat`), `origin: other_device`, độ trễ < 0,1 giây. Lưu ý: `msgType: webchat` là loại tin văn bản, không cho biết gửi từ thiết bị nào; nguồn gửi xác định bằng `origin` |
| 4 | 2026-10-08 | ✅ | **Người lạ thật** (không kết bạn, không trong danh bạ): **không có phoneNumber**; có displayName, zaloName, username, avatar, globalId, userKey; ngày sinh có nếu khách để công khai (người này có). Bạn bè (`is_friend = 1`): có phoneNumber. Người `is_friend = 0` nhưng có trong danh bạ điện thoại: vẫn có phoneNumber. `globalId` ≠ `userId` |
| 5 | 2026-10-08 | Một phần ✅ | Gửi văn bản từ CRM tới bạn bè và người `is_friend = 0` OK, có `delivered_messages`. **Lỗi đã sửa:** echo của Zalo có thể tới **trước** khi `sendMessage` trả `msgId` (lệch 1 ms) → bị ghi nhầm `other_device`. Spike giờ giữ tin của chính mình 3 giây khi đang có lệnh gửi. Production phải ghép theo `external_message_id` theo cả hai thứ tự (ADR 0007) |
| 6 | 2026-10-08 | ✅ | `findUser(SĐT)` của một người bạn → trả đúng `uid`, kèm display_name, zalo_name, avatar, cover, globalId (không trả SĐT). SĐT nhập dạng `0xxxxxxxxx`; `getUserInfo` trả dạng `84…`. **Gửi lời mời kết bạn từ app điện thoại** → CRM nhận `friend_event` loại `REQUEST` (2), `isSelf: true`, kèm lời nhắn; `getFriendRequestStatus` đổi sang `is_requested: 1`. Chưa test: tìm SĐT của người không cho tìm; khách chấp nhận lời mời (`ADD`) |
| 7 | 2026-12-07 (spamkt) | ✅ ba người | **Hai tài khoản thử nghiệm A, B, một người P nhắn cả hai:** `uid`/`userKey` **khác nhau**, `globalId` (32 ký tự) **giống nhau**, kể cả khi P chưa kết bạn với A và đã kết bạn với B; Zalo không trả SĐT ở cả hai. Sự kiện tin đến chỉ có `uidFrom`, muốn có `globalId` phải gọi `getUserInfo`; hạn mức lệnh này chưa biết. Người thứ hai Q (cùng ngày, chưa kết bạn với A, đã kết bạn với B): `uid` khác, `globalId` giống; `globalId` của P và Q **khác nhau**. Người thứ ba R (**chưa kết bạn với cả A và B**): `uid` khác, `globalId` giống. Ba người có ba `globalId` khác nhau. Tất cả trên cùng một cặp tài khoản, một ngày. **Điều kiện vận hành:** tin đầu của R không tới được tài khoản B vì B **bật chặn tin từ người lạ** (chủ dự án xác nhận 07/12): hệ thống không nhận sự kiện nào, không có cảnh báo. Zalo của spa phải tắt chặn; cho phép xong thì tin tới bình thường. Ghi chú cũ (08/10): cần tài khoản Zalo thứ hai. Manh mối: `globalId` ≠ `userId`; `findUser` cũng trả `globalId`. Cho tới khi test, không gộp contact theo `uid`/`globalId` (bất biến 4) |
| 8 | 2026-10-08 | ✅ (đã sửa spike) | **Mất mạng thật 5 phút** (09:22–09:27 VN), khách gửi 4 tin trong lúc đó (2 văn bản, sticker, voice). **Lỗi phát hiện:** zca-js gửi ping nhưng không kiểm tra phản hồi → sau khi có mạng lại, socket đã chết mà vẫn báo `connected`, **không nhận tin nào và không có sự kiện đóng** (~1,5 phút sau mới đóng `1006`). **Đã sửa:** đầu dò sống mỗi 60 giây gửi `requestOldMessages` qua chính socket, 20 giây không có `old_messages` thì khởi động lại. Sau khởi động lại, lấy bù trả 22 tin, **gồm đủ 4 tin gửi trong lúc mất mạng**. Đầu dò được trả lời đều mỗi 60 giây. Lấy bù trả mọi tin kể từ lúc tài khoản được kết nối (≥ 8 giờ); không có tin trước lúc kết nối |
| 9 | 2026-10-08 | ⏳ / chấp nhận | Zalo PC: đã trả lời bằng Q-08 (07/11/2026, chạy song song không bị đá phiên); S2-20 ghi nghiệm thu. Zalo Web: không test; theo README zca-js, mỗi tài khoản chỉ một phiên web, mở Zalo Web sẽ đá phiên CRM (mã `3000`/`3003`). Đưa thành quy định vận hành: không mở Zalo Web bằng tài khoản đã kết nối CRM; CRM báo "phiên bị chiếm" và không tự giành lại. Cập nhật 07/11/2026 (chủ dự án, Q-08): Zalo PC chạy song song không bị đá phiên; chỉ Zalo Web bị đá (3000/3003). |
| 10 | 2026-10-08 | ✅ | Cảm xúc và thu hồi của chính tài khoản về CRM. **Khách (người lạ) thu hồi ảnh** → sự kiện `undo` với `content.globalMsgId` = `msgId` của tin gốc (và `cliMsgId` khớp) → ghép được đúng tin để đánh dấu `recalled_at`. Đã xem với chat 1-1 đến qua `delivered_messages` (`seen: 1`, `seenUids`) |
| 11 | | ⏳ Hoãn | Không test bằng tài khoản thật (gửi dồn dập tới người thật dễ bị coi là spam). Giữ mặc định 20 tin/giờ, cách nhau ≥ 5 giây; đo dần trong UAT bằng tài khoản phòng khám thử nghiệm |

## Kết luận spike (08/10/2026)

**zca-js dùng được cho MVP.** Đã kiểm chứng với tài khoản thật, bạn bè và **người lạ**:
- đăng nhập QR và giữ phiên;
- nhận mọi loại tin (văn bản, sticker, ảnh, video, tệp, voice);
- **đồng bộ tin nhân viên trả lời trên điện thoại** (`origin: other_device`);
- gửi tin từ CRM, chống trùng;
- thu hồi, cảm xúc, đã xem;
- tra Zalo theo SĐT, sự kiện kết bạn;
- lấy bù tin sau khi mất kết nối.

Zalo **không trả SĐT người lạ**, đúng với thiết kế contact tạm "Chưa xác thực".

**3 lỗi tìm ra và đã sửa trong spike** (quy tắc bắt buộc cho production, ghi trong ADR 0007):
1. Listener bị đóng `1006` (sau 35 phút đến 7 giờ) và không tự nối lại → thoát + Docker khởi động lại + đăng nhập bằng phiên đã lưu.
2. Echo tin CRM gửi tới trước khi `sendMessage` trả `msgId` → không phân loại `origin` theo thứ tự đến; ghép theo `external_message_id`.
3. Socket chết sau khi mất mạng mà vẫn báo `connected` ("kết nối ma") → dò sống mỗi 60 giây bằng `requestOldMessages`, 20 giây không phản hồi thì khởi động lại. Mỗi lần kết nối đều lấy bù tin.

**Còn hoãn:** mục 7 (cần tài khoản thứ hai), khách chấp nhận lời mời kết bạn (mục 6), gửi cho người lạ đã chặn tin người lạ (mục 5), tốc độ gửi an toàn (mục 11, đo trong UAT).

