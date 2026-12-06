# Customer PWA — trạng thái planning và các quyết định để chốt plan

Ngày: 06/12/2026; cập nhật khi tiếp tục phiên theo bản bàn giao. Snapshot code đã đối chiếu: `5417f66eb719eb05cdfaef9ab46c903ab5cafaf4`. Trạng thái: **đã ghi nhận C2/C3/C4/C6; C5 chốt tài khoản gửi link, còn mở kênh báo lịch; chờ C1 và chuẩn nghiệm thu giao diện**. Đây là báo cáo quyết định sản phẩm, chưa phải task đầu vào của runner.

## 1. Lịch thực hiện đã được chủ dự án chốt

- S8 đang làm nốt S8-10, sau đó chạy cổng — nguồn: cập nhật trực tiếp của chủ dự án trong phiên này. Không dùng bảng task ở checkout cũ để phủ nhận trạng thái đó.
- Hoàn thiện planning app khách hàng ngay trong lúc chờ S8.
- Triển khai app khách hàng khi manager bước vào đợt test; hai công việc gối đầu, không phải đợi test manager xong mới viết customer.
- Lượt này kiểm tra, chuẩn bị nội dung chốt plan và ghi nhận quyết định. Việc chạy triển khai diễn ra theo mốc đã thống nhất sau khi plan đủ điều kiện thực thi.

Kết luận: thời điểm làm customer đã rõ. Việc còn thiếu để khóa plan là phạm vi bản đầu và một số quy tắc sản phẩm; không cần bàn lại thứ tự customer so với S9.

## 2. Trạng thái plan hiện tại

| Thành phần | Trạng thái | Còn thiếu để giao thực hiện |
| --- | --- | --- |
| Định hướng PWA, mỗi spa một link, xem cơ sở/dịch vụ trước đăng nhập | Đã có trong bản nháp `customer-pwa-plan.md`, mục 1–2; lịch gối đầu được chủ dự án xác nhận ở lượt này. | Đồng bộ vào bộ tài liệu chính thức khi khóa plan; không suy ra mọi lựa chọn kỹ thuật trong bản nháp đã được duyệt. |
| Khung triển khai CP-0…CP-5 | Đã có deliverable, phụ thuộc và tiêu chí thoát (`customer-pwa-plan.md`, mục 5). | Chuyển các phase đề xuất thành story/task với ID hợp lệ; CP chưa phải target runner. |
| Phạm vi V1 | C6 đã giới hạn phần cá nhân; phạm vi bản V1 tổng thể chưa chốt C1. | C1; phân biệt mốc demo danh mục với mốc hoàn thành V1. |
| Xác thực và liên kết hồ sơ | C2/C5 dùng account Zalo của spa đã kết nối hệ thống để tìm Zalo khách theo SĐT rồi gửi link tạo tài khoản/reset; C3 chọn spa xác nhận liên kết khách cũ. | Đặc tả account/session, đăng nhập thường ngày, tra theo SĐT qua gateway, chọn account gửi, khôi phục và trạng thái chờ liên kết CRM. |
| Đặt lịch và nhận kết quả | C4 cho đặt/xem trạng thái, không tự hủy. Lõi lịch cần mở rộng ownership của hold và API cho khách. | Phần báo kết quả/đề xuất/nhắc lịch của C5 còn mở; đặc tả DTO và E2E khách → manager → khách. |
| Nội dung công khai | Đã đề xuất xuất bản chủ động, chưa có task quản trị nội dung tương ứng. | Quy định trường công khai, quyền xuất bản và task manager tối thiểu; không tự công khai mọi bản ghi active. |
| Giao diện customer | Có link tham chiếu, chưa kiểm kê được màn/trạng thái. | Chốt danh sách màn đề xuất ở mục 4; cần mẫu xem được nếu nghiệm thu theo artifact. |
| Tích hợp và kiểm thử | Bản nháp đã nêu hai frontend, shared API, worker/cache và các kiểm tra cần có. | Task bootstrap/build/test customer riêng, ADR/ERD/ma trận truy cập và cách giữ ổn định bản manager đang test. |

**Đánh giá:** đủ cơ sở để chủ dự án chốt phương án sản phẩm; chưa đủ để giao runner triển khai trọn app mà không phải tự đoán các mục trên. Không có cơ sở gán một tỷ lệ phần trăm hoàn thành planning.

## 3. C1…C6 — quyết định đã ghi nhận và phần còn mở

Các mã C1…C6 chỉ dùng trong báo cáo này, không tự đổi trạng thái `open-questions.md`. C2/C3/C4/C6 được khôi phục từ quyết định của chủ dự án trong bản bàn giao; C5 bên dưới dùng phát biểu mới nhất. C1 và các mục ghi “còn mở” vẫn là đề nghị, chưa phải quyết định.

| Mã | Trạng thái | Quyết định / đề nghị hiện tại | Phần còn phải cụ thể hóa |
| --- | --- | --- | --- |
| **C1** | **Chưa chốt** | Đề nghị A: V1 có danh mục spa/cơ sở/dịch vụ công khai, đăng nhập, đặt lịch thật, Lịch hẹn của tôi và tài khoản cơ bản; triển khai danh mục trước để demo. | Chủ dự án xác nhận mục tiêu V1 đầy đủ này hay chỉ danh mục + liên hệ trước. C6 đã chốt ranh giới dữ liệu, chưa thay cho câu trả lời C1. |
| **C2** | **Đã chốt kênh Zalo; đính chính bên đã kết nối** | Dùng account Zalo của spa **đã kết nối hệ thống** để tra Zalo khách theo SĐT rồi gửi link; bỏ phương án SMS. Khách không phải liên kết Zalo hoặc nhắn trước. C5 cụ thể hóa tài khoản gửi và hai loại link. | Thiết kế danh tính/phiên, hợp đồng tra SĐT/gửi link và luồng đăng nhập thường ngày. Không tự suy ra account C5 gửi OTP hoặc link ở mỗi lần đăng nhập. |
| **C3** | **Đã chốt theo đề xuất** | Tài khoản khách riêng với nhân viên; spa xác nhận liên kết hồ sơ CRM lần đầu cho khách cũ. Không tự mở lịch sử chỉ vì khớp SĐT. | Luồng khách mới, hồ sơ chưa liên kết/đã gộp, số nhập sai/đổi chủ; quyền nhân viên xác nhận và audit. |
| **C4** | **Đã chốt giới hạn thao tác** | Khách được đặt lịch và xem trạng thái; không tự hủy. Quy tắc liên hệ spa để hủy vẫn theo Q-43. | API customer và phản hồi giờ spa đề xuất theo vòng booking đã duyệt; không tự thêm khả năng tự dời/hủy lịch. |
| **C5** | **Đã chốt bên gửi và tìm người nhận theo SĐT; báo lịch còn mở** | Chủ cơ sở dùng **một tài khoản Zalo đã kết nối hệ thống, chuyên gửi link tạo tài khoản và link đặt lại mật khẩu tới Zalo khách tìm theo SĐT**. | Tích hợp tra/gửi đúng account/tenant; xử lý không tìm thấy, không gửi được, hạn mức và mất kết nối. Khách nhận kết quả duyệt/từ chối, đề xuất giờ và nhắc lịch qua đâu vẫn cần chủ dự án chốt. |
| **C6** | **Đã chốt theo đề xuất** | Tài khoản cơ bản, lịch hẹn và lịch sử dịch vụ đã hoàn thành được phép xem; liệu trình/số buổi, điểm, thanh toán và dữ liệu da/sức khỏe để sau. | DTO chỉ trả phần được phép cho chính khách. Không coi quyết định này là đã trả lời Q-35. |

### C5 mới — luồng gửi link cần đưa vào đặc tả

Chủ dự án chốt một account chuyên gửi link tạo tài khoản/reset và đính chính: **“dùng zalo đã liên kết trong hệ thống nhắn tin tới zalo của khách theo số điện thoại”**. Bên đã kết nối là account gửi của spa; người nhận được tìm theo SĐT. Bỏ cách hiểu trước đó rằng khách phải liên kết Zalo hoặc chủ động nhắn trước. Quyết định này làm rõ C2/C5; phần thông báo lịch của câu C5 ban đầu vẫn còn mở.

Luồng: **SĐT khách → account Zalo spa đã kết nối tra người nhận → UID trên chính account gửi → hàng đợi gửi link → khách mở link tạo tài khoản/đặt lại mật khẩu**.

Luồng dưới đây là **đề nghị đặc tả**, chưa phải hành vi đã triển khai hoặc toàn bộ chi tiết đã được chủ dự án duyệt:

| Trường hợp | Hành vi cần thiết kế |
| --- | --- |
| Cấu hình người gửi | Chọn account Zalo của spa đã kết nối hệ thống, đúng tenant/cơ sở, làm account chuyên gửi tạo/reset. Không tự yêu cầu thêm account thứ hai. Nếu cần kết nối/quét lại/gỡ thì vẫn theo `channel.connect`. |
| Tạo tài khoản | Lấy SĐT khách trong luồng cấp tài khoản → tra Zalo theo SĐT bằng account gửi → cấp link tạo tài khoản một lần → gửi qua hàng đợi → khách mở link và hoàn tất tạo tài khoản. Không yêu cầu khách liên kết Zalo/nhắn trước; quyền xem CRM cũ chỉ có sau bước spa xác nhận ở C3. |
| Quên/đặt lại mật khẩu | Yêu cầu khôi phục → server xác định tài khoản và SĐT đã gắn với tài khoản đó → tra Zalo theo SĐT trên account gửi → cấp/gửi link reset một lần → khách hoàn tất đặt lại mật khẩu. Không cho request reset thay đích nhận tùy ý; phản hồi công khai không tiết lộ tài khoản/hồ sơ tồn tại. Quy tắc thu hồi link/phiên cũ phải được đặc tả. |
| Không có hội thoại trước đó | Vẫn đi theo luồng tra SĐT đã chốt; không lấy việc thiếu hội thoại làm lý do buộc khách nhắn trước. Cần tích hợp và kiểm chứng khả năng tìm/gửi, có trạng thái không tìm thấy hoặc không gửi được; không hứa mọi SĐT đều tra/gửi thành công. |
| Gửi chậm, lỗi hoặc account mất kết nối | Có trạng thái chờ/không gửi được và đầu mối hỗ trợ; retry có giới hạn và kiểm lại hạn link trước khi gửi. Không báo “đã gửi” chỉ vì đã xếp hàng; chưa chốt kênh dự phòng thì không tự chuyển SMS hoặc account khác. |

Yêu cầu kỹ thuật phải cụ thể hóa thành task CP-0/CP-4:

- Mọi tin gửi vẫn qua hàng đợi có rate limit theo `channel_account_id`, qua `MessagingChannel`/gateway hiện hành; không có đường gửi trực tiếp. Tài khoản chuyên dụng thuộc đúng tenant; quyền kết nối/quét lại/gỡ vẫn theo bất biến hiện hành.
- Định danh người nhận phải gắn với chính account gửi. Q-07 vẫn giữ nguyên: Zalo ID ở account tư vấn không tự chứng minh được người nhận tương ứng trên account chuyên dụng.
- Có hợp đồng lookup theo SĐT và hàng đợi giới hạn lượt tra (`apps/zalo-gateway/src/channel/send-queue.ts:47`, `:85`), nhưng adapter vẫn trả `unsupported` (`apps/zalo-gateway/src/channel/zca-adapter.ts:209`, đối chiếu tại `5417f66e`). CP-4 phải thêm tích hợp gateway/core và test; chưa có bằng chứng luồng SĐT → Zalo → gửi link dùng được. Tra từng khách, giữ hạn mức `findUser` ≤ 10 lần/giờ theo ADR 0001, không tra hàng loạt và không tự mở rộng campaign Q-49/Q-50.
- Chọn account gửi đã kết nối trong đúng tenant/cơ sở; kiểm ràng buộc cấu hình hiện hành. C5 không tự yêu cầu thêm account thứ hai hay mở toàn bộ phần nhiều cơ sở của Q-27.
- Link ràng buộc tenant, tài khoản đích và đúng mục đích; có hạn dùng, dùng một lần, cấp lại/thu hồi được. Không tiêu thụ link ở request xem trước của Zalo; thời hạn cụ thể và thao tác hoàn tất nằm trong hợp đồng auth.
- Thiết kế cách lưu/truyền bí mật của link trong pipeline gửi và nhận echo/lấy bù: token lưu dạng digest ở kho xác thực; nếu phải giữ bản có thể gửi thì mã hóa và giới hạn vòng đời. Không để token thô lọt vào log, audit, lịch sử/xem trước hội thoại hoặc dữ liệu trả cho nhân viên không có quyền. Tin vào vẫn theo bất biến không mất tin; cần đặc tả xử lý tin trên account chuyên dụng và liên kết CRM. Đây là đường nối cần thiết kế, không phải khả năng sẵn có của pipeline tin thường.
- Kiểm đúng/sai tenant, đúng/sai khách; tra SĐT khi chưa có hội thoại, không tìm thấy/không gửi được/hết hạn mức; reset không đổi được SĐT đích tùy ý; link hết hạn/dùng lại/thu hồi, xem trước link, gửi lỗi/mất kết nối và retry bằng provider giả. Kết quả lookup/gửi link không tự chứng minh quyền vào CRM cũ; tạo/reset account không được vượt bước phê duyệt ở C3.

### Các ranh giới còn lại

- **C2:** adapter OTP nhân viên hiện không khả dụng (`apps/api/src/modules/auth/otp-channel.ts:47`) không thực hiện được luồng Zalo customer này. Không cần chọn SMS provider theo đề nghị cũ; cần task customer auth và tích hợp gửi link riêng.
- **C3:** khách cũ có bước hỗ trợ liên kết lần đầu. Nếu nhận yêu cầu trước liên kết, phải đặc tả luồng riêng; không tự gán hồ sơ hoặc tạo hồ sơ trùng SĐT.
- **C4:** xác nhận giờ đề xuất có trong vòng booking cũ; đưa vào app cần endpoint cho đúng khách sở hữu lịch, không cấp quyền nhân viên cho khách.
- **C5 — báo lịch:** danh mục công khai không đòi hỏi hội thoại Zalo. Với booking cần quyết định kênh báo kết quả và trường hợp thiếu hội thoại. Phương án còn đề nghị: trạng thái trong app + Zalo cơ sở khi có hội thoại hợp lệ + nhãn manager “Chưa báo khách” khi không gửi được; account chuyên dụng chỉ nhận hai loại tin đã chốt ở trên. Push nhân viên đang gắn phiên nhân viên, chưa phải push khách (`apps/api/src/modules/push/push-subscriptions.repository.ts:24`).
- **C6:** lịch sử dịch vụ chỉ là phần được phép trả cho chính khách, không gồm tin nội bộ, ghi chú bác sỹ hoặc ảnh da/sức khỏe.

## 4. Danh sách nhóm màn đề nghị để khóa phạm vi

Danh sách này tương ứng baseline **C1=A (đề nghị), C6 đã chốt**, chưa phải kết luận artifact có đúng từng màn.

| Nhóm màn | Nội dung cần có |
| --- | --- |
| Trang chủ | Nhận diện spa, cơ sở/dịch vụ nổi bật được xuất bản, liên hệ, lời mời cài có thể đóng. |
| Cơ sở | Danh sách/chi tiết, địa chỉ/giờ/liên hệ công khai, dịch vụ tại cơ sở; spa một cơ sở không bắt chọn lại. |
| Dịch vụ | Danh sách/chi tiết, lọc/tìm, mô tả, thời lượng, giá tham khảo nếu xuất bản, cơ sở cung cấp. |
| Đặt lịch | Chọn cơ sở/dịch vụ/ngày giờ; đăng nhập trước real hold/submit; kiểm lại khả dụng, đồng ý liên hệ, trạng thái hold và retry. |
| Kết quả và đề xuất | Đã nhận yêu cầu, đã xác nhận, từ chối, giờ mới được đề xuất và thao tác xác nhận; không hiện thành công giả. |
| Lịch hẹn của tôi | Sắp tới/lịch sử, chi tiết và trạng thái, liên hệ spa; chỉ dữ liệu của đúng khách. |
| Tài khoản | Thông tin cơ bản được phép sửa, đăng xuất, khôi phục theo C2/C5, chờ liên kết CRM theo C3. Đổi số hoặc sửa định danh cần xác minh lại, không cập nhật tùy ý. |
| Đăng nhập, tạo tài khoản và đặt lại mật khẩu | Nhận SĐT theo hợp đồng tạo/reset; link gửi tới Zalo tìm theo số đó. Có trạng thái chờ tra/chờ gửi, không tìm thấy/không gửi được/hết hạn mức, link hết hạn/đã dùng, hết phiên; cách đăng nhập thường ngày theo hợp đồng CP-0. |
| Trạng thái dùng chung | Guest, loading, empty, lỗi/retry, tenant tắt, offline và cập nhật PWA. |

**Chuẩn hình ảnh còn thiếu:** thử lại link artifact ngày 06/12 bằng công cụ fetch vẫn chỉ nhận trang vỏ “Claude Artifact”. Có hai cách chốt rõ ràng:

1. Dùng artifact làm chuẩn: cần nguồn/ảnh xem được trước khi hoàn tất backlog chi tiết giao diện và nghiệm thu giống mẫu.
2. Chấp thuận danh sách màn trên và wireframe customer riêng theo bộ nhận diện/token đã có; khi đó artifact là tham khảo, không dùng làm điều kiện phải giống từng màn.

Đề nghị phương án 2 nếu chưa lấy được mẫu xem được để planning và dựng khung không bị đứng; đây là lựa chọn cần chủ dự án xác nhận, không tự thay chuẩn thiết kế.

## 5. Phương án kỹ thuật để đội triển khai tự cụ thể hóa

Những mục này cần review và task rõ, không cần đẩy lại chủ dự án thành các câu hỏi kỹ thuật vụn:

- Frontend riêng `apps/customer-web`, dùng chung API/lõi nghiệp vụ với manager; không tạo thêm kho dữ liệu khách hàng độc lập.
- Giữ tenant theo hostname hợp lệ và `withTenant`; không dùng `spaId` tùy ý để chọn tenant. Route customer đề nghị `/khach/` trên subdomain của spa; xác nhận khả thi bằng task tích hợp sớm. Nếu kiểm chứng buộc đổi URL hiển thị cho khách thì báo lại trước khi đổi.
- Manifest/asset/worker/cache và phiên customer tách đúng ranh giới; kiểm hai thương hiệu trên cùng một build và kiểm manager/customer cùng host. Code hiện đăng ký worker quản lý scope `/` (`apps/web/lib/pwa-registration.tsx:36`).
- Danh mục chỉ hiện bản ghi đã xuất bản. Đề nghị Chủ sở hữu quản lý thương hiệu/danh mục chung; người được cấp quyền phù hợp quản lý thông tin công khai của cơ sở trong phạm vi. Không mở quyền sửa dữ liệu toàn tenant cho Quản lý chỉ có phạm vi cơ sở.
- Account/session/principal customer riêng; phân biệt khách với nhân viên ở guard và OpenAPI. Quyền sở hữu lấy từ phiên đã xác minh, không tin customer ID từ client.
- Chọn account Zalo đã kết nối cho tạo/reset; bổ sung tra SĐT trên đúng account và bảo vệ token trong pipeline gửi là task tích hợp riêng theo C2/C5, không phải bật adapter OTP nhân viên. Liên kết CRM theo C3 tách khỏi lookup người nhận. Kênh báo lịch giữ là quyết định mở.
- Mở rộng mô hình hold/source của booking bằng migration cộng thêm; giữ booking token hiện tại. Hold đang ràng buộc booking link (`apps/api/src/db/schema/index.ts:4244`), scope `own` hiện trỏ người làm (`apps/api/src/modules/booking/appointment-scope.ts:18`).
- API customer có DTO riêng; DTO nhân viên đang có `internalNote` (`apps/api/src/modules/booking/appointment-dto.ts:23`). Cache phần vỏ app; chưa lưu dữ liệu cá nhân để dùng offline hay xếp hàng gửi lịch khi offline.
- Ràng buộc và chống trùng nằm ở server; test tranh chỗ giữa luồng token, luồng nhân viên và luồng customer. Job/outbox theo tenant, audit cùng transaction, nhà cung cấp bên ngoài dùng giả lập trong test.
- Bổ sung lệnh kiểm/build/image/generated-file gate/E2E cho workspace customer. Makefile hiện liệt kê web quản lý và ba runtime image cũ (`Makefile:263`, `:342`, `:349`).

Nếu chủ dự án có yêu cầu khác về URL hoặc ai được xuất bản nội dung, ghi ngoại lệ đó cùng các câu trả lời còn mở; không cần chọn lại C2/C3/C4/C6.

## 6. Planning cần hoàn tất và cách triển khai cùng test manager

### Hồ sơ phải có trước khi giao runner trọn app

1. Chốt C1, phần báo lịch còn mở của C5 và chuẩn giao diện; cụ thể hóa hợp đồng tra Zalo theo SĐT/gửi link và đăng nhập thường ngày theo C2/C5. Giữ nguyên các quyết định đã ghi nhận, không mặc định quay lại SMS hoặc yêu cầu khách liên kết Zalo trước.
2. Story customer portal riêng, ánh xạ từng màn/API/quy tắc và tiêu chí nghiệm thu; không nhầm với bộ US-CUS cho CRM nhân viên.
3. ADR/kiến trúc và ERD: public publication, danh tính/phiên/linkage, account gửi tạo/reset và bảo vệ bí mật trong pipeline, owner/source hold, DTO và thông báo khách; đủ để chia migration an toàn.
4. Wireframe/danh sách trạng thái và hợp đồng dữ liệu ổn định cho UI đi trước bằng fixture.
5. File task ID hợp lệ, phụ thuộc, vùng nhạy cảm, giới hạn PR và lệnh kiểm chứng theo Docker/make. CP chỉ là mã phase đề xuất, chưa dùng để chạy runner.
6. Cập nhật roadmap/kiến trúc/phạm vi tương ứng; mọi thay đổi so với Q-35/Q-38/Q-43 phải được ghi rõ theo quyết định mới, không tự đánh các câu này là đã trả lời.

### Trình tự đề nghị

| Mốc | Việc làm | Điểm kiểm soát |
| --- | --- | --- |
| Ngay trong lúc S8-10/cổng | Hoàn tất hồ sơ planning, chuẩn màn, hợp đồng API và quyết định sản phẩm. | Không lấy báo cáo snapshot cũ làm trạng thái S8 hiện hành. |
| Khi manager vào đợt test | Bắt đầu workspace/customer shell và UI theo hợp đồng; phát triển public API/PWA theo task đã duyệt. | Worktree, Compose, DB/volume và cổng riêng; manager test trên commit đã ghi nhận. |
| Các phase giữa | CP-2/CP-3: public UI/API/xuất bản/PWA và preview đầy đủ hành trình cá nhân. | Fixture chỉ dùng đúng môi trường preview/test; không để production báo đặt lịch thành công giả. |
| Gần cuối trải nghiệm UI | CP-4: tích hợp đăng nhập, link tạo/reset từ Zalo chuyên dụng, linkage CRM; CP-5: real hold/booking/my appointments/đề xuất. | Thiết kế auth/ownership/sender đã có từ CP-0, không đợi đến đây mới quyết định. |
| Tích hợp cùng manager | Lấy commit tích hợp mới để chạy hồi quy vòng khách → manager → khách. | Không đổi ngầm commit đang được manager test; mọi thay đổi backend chung được kiểm lại trên mốc mới. |

Nếu đợt test manager bao gồm chính cổng S8, customer vẫn có thể được phát triển trên nhánh riêng theo lịch chủ dự án; không đưa commit customer vào mốc mà cổng đang kiểm. Cổng đỏ và quy tắc đóng băng `dev` vẫn có hiệu lực cho việc merge.

Q-68/pilot campaign là cổng vận hành/phát hành hiện có, không được dùng làm lý do hoãn planning hoặc triển khai customer trên nhánh riêng. Điều kiện mở production vẫn theo chính sách phát hành đã duyệt.

### Nghiệm thu customer V1 đề nghị

- Khách chưa đăng nhập xem đúng nội dung công khai của spa; không thấy dữ liệu chưa xuất bản hoặc spa khác.
- Khách mới và khách cũ đi đúng hai nhánh liên kết ở C3; không đọc được lịch của khách khác cùng tenant.
- Tạo/reset dùng đúng Zalo spa đã kết nối để tra/gửi tới Zalo khách theo SĐT, kể cả chưa có hội thoại. Kiểm không tìm thấy/không gửi được/hạn mức, reset không đổi đích nhận, link một lần/hết hạn/thu hồi, xem trước link, mất kết nối và retry bằng kênh giả. Không lộ bí mật link qua API/log/lịch sử hội thoại.
- Gửi yêu cầu một lần → manager thấy một lịch → duyệt/đề xuất/từ chối → khách thấy và phản hồi đúng; retry không nhân bản lịch.
- Hai người tranh suất cuối chỉ một người giữ/đặt được theo quy tắc booking; token flow cũ tiếp tục qua hồi quy.
- Phân biệt tra/gửi link tạo/reset theo SĐT với kênh thông báo lịch còn mở; không áp điều kiện phải có hội thoại sẵn của luồng báo lịch hiện tại sang luồng tạo/reset. Manager phân biệt đã đổi trạng thái với đã báo khách; chưa chốt kênh báo lịch thì chưa kết luận hành trình booking hoàn chỉnh.
- Kiểm cài/mở lại PWA trên thiết bị thật, link từ Zalo, hết phiên, offline, worker/cache và cập nhật; kết quả ghi đúng app/commit đã kiểm.

## 7. Những câu còn cần chủ dự án chốt

1. **C1:** V1 đầy đủ như đề nghị (danh mục + đăng nhập + đặt lịch thật + Lịch hẹn của tôi + tài khoản cơ bản) hay chỉ danh mục/liên hệ trước?
2. **C5 — báo lịch:** kết quả duyệt/từ chối, đề xuất giờ và nhắc lịch dùng kênh nào? Đề nghị trạng thái trong app + Zalo tư vấn của cơ sở khi gửi được; manager theo dõi “Chưa báo khách” để hỗ trợ. Account tạo/reset giữ đúng phạm vi đã chốt.
3. **Giao diện:** cung cấp nguồn/ảnh artifact để làm chuẩn, hay duyệt danh sách màn và wireframe riêng ở mục 4?

Luồng tra Zalo theo SĐT từ account spa đã kết nối đã được chủ dự án làm rõ; CP-0 cần cụ thể hóa hợp đồng, lỗi/hạn mức và đăng nhập thường ngày. Các câu trả lời còn lại không thay các lựa chọn C2/C3/C4/C6 đã ghi nhận hoặc tự mở thêm mục đích gửi cho account chuyên dụng.

## 8. Phạm vi kiểm tra lượt này

- Đọc lại plan customer, các quyết định Q-35/Q-38/Q-43/Q-44, danh mục tài liệu hiện có và Git tại HEAD `5417f66e`.
- Lượt tiếp tục xác minh Git vẫn ở HEAD `5417f66e`, detached; ba báo cáo customer vẫn untracked. Các điểm nối code được giữ từ lượt đối chiếu trước trên cùng HEAD, không có lượt review lại toàn bộ ứng dụng. Trạng thái S8 dùng cập nhật trực tiếp của chủ dự án; không suy ra runner đã xong cổng.
- Thử lại link artifact; chưa xem được UI. Ảnh có sẵn trong thư mục attachment là màn chọn session, không phải thiết kế customer.
- Lượt tiếp tục đồng bộ quyết định C2/C3/C4/C6 theo bản bàn giao và C5 mới nhất vào ba báo cáo; sau đính chính đã sửa bên “đã liên kết” thành account gửi của spa và đích nhận tra theo SĐT. Đã đối chiếu hợp đồng lookup và adapter gateway tại các dòng dẫn ở mục 3. Chỉ cập nhật tài liệu planning/báo cáo; chưa chạy test/build/migration ứng dụng vì không sửa code. Không khẳng định toàn bộ plan đã được duyệt hay runner đã bắt đầu.
