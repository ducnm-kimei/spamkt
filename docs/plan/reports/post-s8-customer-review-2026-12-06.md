# Rà soát kế hoạch app khách hàng và lộ trình sau S8

Ngày báo cáo: 06/12/2026. Snapshot code đối chiếu: `5417f66eb719eb05cdfaef9ab46c903ab5cafaf4`.

**Cập nhật theo chủ dự án sau báo cáo:** S8 đang làm nốt S8-10 rồi chạy cổng. Planning customer hoàn thiện ngay trong lúc chờ S8; triển khai customer khi test manager, không chờ đợt test manager kết thúc hay S9 hoàn tất. Phần trạng thái S8 bên dưới chỉ là snapshot tài liệu cũ. Báo cáo phục vụ chốt customer hiện tại: `docs/plan/reports/customer-pwa-decision-review-2026-12-06.md`.

**Cập nhật quyết định customer khi tiếp tục phiên:** C2 dùng Zalo thay SMS; C3 spa xác nhận liên kết CRM lần đầu cho khách cũ; C4 khách đặt/xem trạng thái, không tự hủy; C6 chỉ tài khoản cơ bản, lịch hẹn và lịch sử dịch vụ được phép xem. Với **C5**, chủ cơ sở dùng **một account Zalo đã kết nối trong hệ thống để tìm Zalo khách theo SĐT rồi gửi link tạo tài khoản/đặt lại mật khẩu**. Bên “đã liên kết” là account gửi của spa; khách không phải liên kết Zalo hoặc nhắn trước. Account này chuyên cho hai loại link đã chốt. Kênh báo kết quả/đề xuất/nhắc lịch vẫn còn mở; C1 và chuẩn giao diện cũng chưa chốt. Nội dung đề xuất cũ bên dưới được đọc cùng cập nhật này.

Đây là báo cáo rà soát và đề xuất sản phẩm; các đề xuất chưa thay thế roadmap, quyết định nghiệp vụ hoặc task đã duyệt. “App customer” trong báo cáo được hiểu là PWA dành cho khách của từng spa, theo bản nháp `docs/plan/reports/customer-pwa-plan.md`, phân biệt với CRM khách hàng của nhân viên.

## 1. Đề xuất chính

Giữ S9 là bước ổn định sản phẩm và chuẩn bị go-live. Phát triển customer thành một nhánh công việc riêng: danh mục spa/cơ sở/dịch vụ công khai trước; đăng nhập, liên kết hồ sơ và đặt lịch thật sau. Hai nhánh cùng dùng backend và dữ liệu nghiệp vụ, nhưng có điều kiện nghiệm thu riêng.

Nên tiếp tục hướng `apps/customer-web` riêng, dùng chung `apps/api`. Chốt hợp đồng API, mô hình danh tính khách và cách đặt app trên tên miền ngay ở bước thiết kế; có thể để phần giao diện và tích hợp đăng nhập gần cuối như bản nháp đề xuất. Nếu dời cả thiết kế xác thực tới cuối, phần lịch hẹn cá nhân và giữ chỗ có nguy cơ phải làm lại.

Thứ tự ưu tiên đề xuất:

1. Hoàn tất các phần S8 còn lại và cổng sprint.
2. Cụ thể hóa S9 thành task có bằng chứng nghiệm thu; chuẩn bị các quyết định triển khai và pilot cần thời gian thực.
3. Song song, hoàn tất thiết kế customer và dựng trải nghiệm công khai có thể thử được.
4. Sau nghiệm thu trải nghiệm công khai, triển khai danh tính khách, đặt lịch và “Lịch hẹn của tôi”.
5. Sau phản hồi pilot, ưu tiên liệu trình/số buổi và nhu cầu nhiều cơ sở; các tính năng này cần quyết định nghiệp vụ riêng.

## 2. Hiện trạng có bằng chứng

| Hạng mục | Quan sát tại checkout | Ý nghĩa |
| --- | --- | --- |
| S7 | Bảng task đánh dấu 21/21 `done` (`docs/plan/tasks/S7.md:35`). Roadmap vẫn ghi kế hoạch chờ merge, chưa mở luồng code (`docs/plan/sprint-plan.md:18`). | Roadmap có thông tin cũ. Bảng task không tự chứng minh cổng sprint hay pilot đã đạt. |
| S8 | 18 task: 14 `done`, S8-16 `in_progress`, S8-17/S8-10/S8-18 `todo` (`docs/plan/tasks/S8.md:40`). | Chưa thể coi phần kho đã đóng sprint. Số task không đại diện tỷ lệ hoàn thành sản phẩm. |
| Thứ tự cuối S8 | Ghi chú 05/12 yêu cầu S8-17 chờ toàn bộ S8-16; sau đó bộ test và soát ảnh (`docs/plan/tasks/S8.md:237`, `:56`). | Khi tiếp tục điều phối cần đọc cả chỉ thị bổ sung, không chỉ bảng phụ thuộc. Log Git đã có commit mang tên phase S8-17 nên cần đối soát trạng thái trước khi mở việc tiếp. |
| S9 | Roadmap có một dòng về tải chat, bảo mật, PWA, vận hành, go-live 3–5 spa (`docs/plan/sprint-plan.md:20`); chưa có `docs/plan/tasks/S9.md` trong thư mục task đã kiểm tra. | Có mục tiêu nhưng chưa có kế hoạch đủ để runner thực thi. |
| Customer | Có bản nháp ngày 05/12, đang untracked. Thư mục `apps/` chỉ có `api`, `web`, `zalo-gateway`; tìm trong mã ứng dụng chưa thấy `customer-web`, `customer-portal`, `customer_accounts`, `customer_sessions`. | Customer hiện ở bước đề xuất; chưa có bằng chứng đã triển khai các thành phần nêu trên. |
| Phạm vi chính thức | `CLAUDE.md:74` và `docs/plan/sprint-plan.md:26` vẫn đặt app khách native ở Phase 2. Bản nháp đề xuất đưa customer PWA lên sớm (`customer-pwa-plan.md`, mục 1). | Khi chấp thuận hướng thực thi, cần đồng bộ phạm vi PWA mới vào tài liệu chính thức. |

Tại lần rà soát ban đầu, checkout detached HEAD và có ba file workflow đang sửa dở. Lượt tiếp tục vẫn ở HEAD `5417f66e`, không còn thấy sửa đổi file tracked; ba báo cáo customer là untracked. Không dùng trạng thái Git local để suy diễn runner đang chạy hay PR nào đã merge trên remote. Không tìm thấy `.cook2/S7/OWNER-REPORT.md` ở lần rà soát ban đầu; trạng thái cổng vận hành chưa được kiểm chứng.

## 3. Đánh giá bản kế hoạch customer hiện có

### Những điểm nên giữ

- Truy cập bằng link của spa, xem cơ sở/dịch vụ không cần đăng nhập.
- Tách frontend customer và manager, dùng chung nguồn dữ liệu nghiệp vụ.
- Tenant được xác định từ hostname hợp lệ; `spaId` do client gửi không được chọn ngữ cảnh dữ liệu.
- Phân biệt dữ liệu vận hành đang active với dữ liệu được chủ spa chủ động công khai.
- Chỉ cache phần vỏ giao diện ở bản đầu; đặt lịch cần mạng và kiểm lại khả dụng.
- Giữ trải nghiệm booking token hiện tại trong khi bổ sung luồng customer có phiên đăng nhập.
- Chia giai đoạn CP-0…CP-5, cho phép UI đi trước bằng fixture; ghi rõ các mã CP chưa phải target chạy của runner.

Các điểm này có trong `docs/plan/reports/customer-pwa-plan.md`, các mục 2, 4, 5 và 6. Đây là đánh giá tính hợp lý của bản nháp, không xác nhận lại các quyết định mà bản nháp ghi là đã có trong hội thoại trước.

### Những chỗ cần bổ sung trước khi triển khai tương ứng

| Ưu tiên | Khoảng trống / rủi ro | Bằng chứng | Đề xuất xử lý |
| --- | --- | --- | --- |
| P0 trước dữ liệu cá nhân | Cơ chế xác thực toàn cục hiện nhận danh tính nhân viên; chưa có chế độ truy cập customer. | `apps/api/src/platform/security/route-access.ts:34`; `apps/api/src/modules/auth/auth.guard.ts:143`. | Thêm task riêng cho danh tính customer, guard, audience và session; cập nhật OpenAPI và test độ phủ route. Chứng minh token nhân viên và token khách không thay thế nhau. |
| P0 trước dữ liệu cá nhân | RLS cách ly spa, chưa đủ cách ly hai khách trong cùng spa; scope `own` của lịch hiện là người thực hiện dịch vụ. | `apps/api/src/modules/booking/appointment-scope.ts:18`; `apps/api/src/modules/booking/customer-appointments.controller.ts:29`. | API “của tôi” lấy customer từ phiên đã xác minh và lọc quyền sở hữu ở server; có test hai khách cùng tenant và hai tenant. |
| P0 trước đặt lịch thật | Hold và chuyển hold hiện gắn booking link, không phải phiên khách. | `apps/api/src/modules/booking/hold.service.ts:34`, `:138`; `apps/api/src/db/schema/index.ts:4244`. | Chọn mô hình owner/source rõ ràng, thiết kế migration cộng thêm và kiểm thử tranh chỗ giữa cả luồng token cũ lẫn luồng customer mới. Không dùng UUID phiên thay booking-link ID vào code cũ. |
| P0 trước đặt lịch thật | Khách tự đến từ link spa có thể chưa có hội thoại Zalo để nhận kết quả. | `apps/api/src/modules/booking/appointment-notice.ts:93`, `:138`. | Có task cho thông báo trạng thái, đề xuất giờ khác và cách khách xác nhận. Đề xuất V1 dùng trạng thái trong app + mục “Chưa báo khách” cho nhân viên xử lý; chỉ chọn thêm kênh tự động khi có quyết định. |
| P1 trước CP-1/CP-2C | `/khach/` chưa có hợp đồng tích hợp với app quản lý. | Worker quản lý scope `/`: `apps/web/lib/pwa-registration.tsx:36`; manifest root: `apps/web/app/manifest.ts:15`; Caddy hiện chuyển phần còn lại về một web app: `deploy/docker/Caddyfile:25`. | Thử nghiệm tích hợp hai app trên cùng host trước: đường dẫn asset, điều hướng, manifest, worker, offline, cập nhật, cài hai app và quay lại từ link. Không coi scope lồng nhau là lỗi đã xảy ra; đây là rủi ro thiết kế cần chứng minh. |
| P1 trước CP-2C/CP-3 | Customer nhiều spa cần thương hiệu và dữ liệu render đúng tenant, trong khi manifest quản lý hiện được dựng tĩnh lúc build. | `apps/web/app/manifest.ts:6`; phân giải tenant theo Host: `apps/api/src/platform/tenant/tenant.ts:150`. | Thiết kế HTML/metadata/manifest theo host đã kiểm tra; định danh manifest riêng cho customer; kiểm cache phía server và client bằng hai spa trên cùng một bản build. Khi render server gọi API nội bộ, phải truyền ngữ cảnh host theo cơ chế tin cậy đã thiết kế, không để client tùy ý chọn tenant. |
| P1 trước public API | Chưa có mô hình xuất bản danh mục cho customer. | `services` có tên/mô tả/danh mục/giá nhưng chưa có trường xuất bản trong định nghĩa đã kiểm tra: `apps/api/src/db/schema/index.ts:3214`. | Bổ sung trạng thái công khai theo tenant/cơ sở/dịch vụ, DTO chỉ gồm trường được phép và màn quản lý xuất bản tối thiểu. Không cần dựng CMS lớn cho V1. |
| P1 trước CP-4 | Adapter OTP nhân viên unavailable không thực hiện được luồng customer đã chọn; lookup SĐT ở gateway chưa được nối tới provider. | `apps/api/src/modules/auth/otp-channel.ts:47`; `apps/zalo-gateway/src/channel/send-queue.ts:47`, `:85`; `apps/zalo-gateway/src/channel/zca-adapter.ts:209` (lookup trả `unsupported`, kiểm tại `5417f66e`). | C2/C5 chọn account Zalo spa đã kết nối tra người nhận theo SĐT rồi gửi link tạo/reset. Cần task tích hợp lookup, danh tính/phiên/CRM linkage và bảo vệ link; đặc tả đăng nhập thường ngày, không tìm thấy/không gửi được/hạn mức. C3 vẫn yêu cầu spa xác nhận quyền vào CRM cũ. |
| P1 trước API cá nhân | DTO lịch nhân viên chứa ghi chú nội bộ và dữ liệu vận hành. | `apps/api/src/modules/booking/appointment-dto.ts:23`. | Tạo DTO customer theo danh sách trường được phép. Chưa đưa ghi chú bác sỹ, ảnh, tin nhắn nội bộ hoặc timeline nhân viên sang app khách. |
| P1 trước nghiệm thu workspace | Các lệnh kiểm web và build image hiện liệt kê app quản lý. | `Makefile:263`, `:342`, `:349`. | Task bootstrap customer phải mở rộng generated-file gate, typecheck/test/token check/build/image và E2E. `make web-check` hiện tại không chứng minh app mới được kiểm. |

P0/P1 trong bảng là thứ tự giải quyết của đề xuất kế hoạch, không phải kết luận đã tìm thấy lỗ hổng production.

## 4. Brainstorm trải nghiệm customer

### Bản công khai: khách hiểu spa và dễ liên hệ

Đề xuất điều hướng ban đầu gồm **Trang chủ · Dịch vụ · Cơ sở**. Chỉ hiện mục tài khoản khi có chức năng dùng được. Spa một cơ sở vào thẳng thông tin cơ sở đó, không bắt chọn thêm.

| Màn / hành vi | Giá trị cho khách | Tiêu chí đề xuất |
| --- | --- | --- |
| Trang chủ thương hiệu spa | Nhận ra đúng spa khi mở link từ Zalo hoặc QR. | Tên/logo/liên hệ đúng tenant; nội dung thiếu vẫn có bố cục sử dụng được. |
| Danh sách và chi tiết dịch vụ | Biết spa có dịch vụ gì, thời lượng, giá tham khảo khi được xuất bản. | Tìm/lọc gọn; chỉ ra cơ sở có dịch vụ; không suy diễn giá trống thành miễn phí. |
| Chi tiết cơ sở | Biết địa chỉ, giờ mở cửa, số liên hệ công khai. | Có hành động gọi/Zalo hoặc mở chỉ đường nếu dữ liệu công khai đã được xác nhận. |
| Link tới đúng dịch vụ/cơ sở | Nhân viên chia sẻ đúng nội dung đang tư vấn. | Mở trực tiếp và refresh đúng trang; giữ đích đến khi hướng dẫn mở trình duyệt ngoài. |
| Mời cài PWA | Khách có đường quay lại nhanh. | Duyệt bình thường khi từ chối; lời mời có thể đóng; hướng dẫn phù hợp thiết bị. |

Trước khi có booking customer thật, nút hành động chính nên là “Liên hệ đặt lịch”. Có thể thêm màn chọn dịch vụ/ngày giờ ở môi trường preview; chỉ bật nút tạo yêu cầu trên production khi backend, xác thực và cách báo kết quả đã nghiệm thu.

Không đặt số lượt cài PWA làm thước đo giá trị duy nhất. Đề xuất đo lượt mở chi tiết dịch vụ, bấm liên hệ, khách quay lại và sau này là yêu cầu đặt lịch hợp lệ. Sự kiện đo không mang tên, SĐT hay thông tin sức khỏe; chọn hạ tầng đo phù hợp nguyên tắc dữ liệu của dự án.

### Bản có tài khoản: hoàn chỉnh một vòng đặt lịch

Luồng đề xuất: **xem dịch vụ → chọn cơ sở/ngày giờ → đăng nhập khi thực hiện hành động riêng tư → kiểm lại khả dụng → giữ chỗ → gửi một yêu cầu → xem quản lý duyệt/đề xuất/từ chối → xem lịch sắp tới**.

- “Lịch hẹn của tôi” có trạng thái thật và thời điểm cập nhật; tách “Đã nhận yêu cầu” khỏi “Đã xác nhận”.
- Đăng nhập xong trở lại lựa chọn trước đó; nếu giờ không còn trống thì cho chọn lại, không hứa đã giữ.
- Khách mới chưa có CRM, khách cũ chưa liên kết, hồ sơ đã gộp và SĐT đổi chủ phải có hành vi rõ ràng. Đề xuất không tự cấp lịch sử hồ sơ cũ cho tài khoản mới chỉ vì trùng SĐT.
- Bản đầu hiển thị lịch sử dịch vụ từ lịch đã hoàn thành và được phép công khai cho chính khách; không đồng nhất lịch sử này với hồ sơ da/sức khỏe.
- Hủy/đổi lịch tự phục vụ cần quyết định riêng: Q-43 hiện yêu cầu nhắn Zalo để hủy, Q-37 giữ máy trạng thái theo brief. Trước khi được duyệt thay đổi, có thể cung cấp nút liên hệ/yêu cầu hỗ trợ thay vì tự đổi trạng thái.
- Khi không gửi được Zalo, app vẫn hiển thị đúng trạng thái và manager thấy việc cần liên hệ. Push khách là một hạng mục riêng vì subscription hiện gắn `user_sessions` của nhân viên (`apps/api/src/modules/push/push-subscriptions.repository.ts:24`).

### Bản quay lại sử dụng: chọn sau pilot

Đề xuất ưu tiên **đặt lại dịch vụ đã dùng** và **gói liệu trình/số buổi còn lại** trước hệ thống tích điểm phức tạp. Đặt lại vẫn kiểm giá/dịch vụ/khả dụng hiện hành; không chép nguyên điều kiện cũ. Liệu trình chỉ được đưa vào phạm vi sau khi giải quyết Q-35.

Các ý tưởng sau nên giữ trong backlog để đánh giá theo phản hồi: nội dung chăm sóc sau buổi làm do spa xuất bản; yêu cầu tư vấn; đánh giá buổi làm; voucher; điểm; thanh toán; app native. Mỗi ý tưởng cần mục tiêu, dữ liệu nguồn và điều kiện quyền riêng tư riêng, chưa mặc nhiên thuộc customer V1.

## 5. Lộ trình đề xuất từ cuối S8

Các gói bên dưới là nội dung để lập task, chưa phải ID sprint hay target runner được cấp mới.

| Nhánh / mốc | Đầu ra cần có | Có thể tiến hành khi nào | Điều kiện kết thúc |
| --- | --- | --- | --- |
| Đóng S8 | S8-16 → S8-17 → S8-10 → S8-18 theo chỉ thị cuối task; đối soát phase đã merge trước khi chạy tiếp. | Theo trạng thái thực tế của từng task. | Tiêu chí task và cổng sprint có bằng chứng; ghi rõ mặc định kho còn chờ xác nhận. |
| S9: chuẩn bị phát hành | Task tải/độ bền, bảo mật, triển khai/khôi phục, PWA thật, onboarding và vận hành. | Có thể lập kế hoạch ngay; các kiểm thử tích hợp cuối dựa trên bản S7/S8 đã ổn định. | Có ứng viên phát hành đã kiểm chứng và checklist go-live tách khỏi điều kiện hoàn thành code. |
| Customer CP-0/CP-1 | Danh sách màn, hợp đồng dữ liệu, thiết kế danh tính và routing; workspace chạy được. | Song song khâu ổn định S8/S9 nếu còn dung lượng luồng. | Chứng minh hai frontend cùng backend; build/test đúng app; thiết kế tenant và xác thực được review. |
| Customer CP-2/CP-3 | Danh mục công khai, cơ chế xuất bản từ manager, PWA và dữ liệu thật. | Sau hợp đồng; UI/API có thể làm song song. | Hành trình guest hoàn chỉnh; không lộ dữ liệu nội bộ; thử trên thiết bị thật. Phát hành thực tế theo rollout được duyệt. |
| Customer CP-4/CP-5 | Đăng nhập/liên kết CRM, đặt lịch thật, lịch của tôi, cách nhận và phản hồi đề xuất. | Sau nghiệm thu trải nghiệm; đã chốt đăng nhập, booking và thông báo. | E2E khách → quản lý → khách qua browser/API/DB với provider bên ngoài giả lập; không trùng lịch, không lộ hồ sơ người khác, không tạo hai lần khi retry. |
| Sau pilot | Chọn liệu trình, nhiều cơ sở, kênh chính thức hoặc native theo dữ liệu sử dụng. | Khi có nhu cầu và quyết định phạm vi. | Từng mục có story, quy tắc dữ liệu và cổng nghiệm thu riêng. |

Giới hạn song song vẫn theo mức tối đa hiện có của repo; không tạo thêm một nhóm customer vượt giới hạn đó. File chung như lockfile, schema/journal migration, OpenAPI/client, Caddy/Compose cần một đầu mối tích hợp và tuần tự các thay đổi xung đột.

### S9 cần được tách thành các gói rõ ràng

| Gói đề xuất | Nội dung | Bằng chứng tối thiểu |
| --- | --- | --- |
| Tải và độ bền chat | Đo tin vào, realtime, push, backlog, reconnect/bù tin; giữ campaign không làm nghẽn chat tay. | Báo cáo workload, cấu hình máy, p95 và đối soát mất/trùng; mục tiêu brief §13: tin hiện < 2 giây p95, push < 5 giây, API < 300 ms p95, PWA mở < 2 giây trên 4G. Đây là ngưỡng cần kiểm chứng, không phải số đo đã đạt. |
| Bảo mật và cách ly | Rà tenant/scope, thu hồi phiên, xuất file, URL media, consent và dữ liệu đầu ra. | Ma trận hồi quy trên Postgres thật và báo cáo phát hiện đã đối chiếu code. Đây là kiểm kỹ thuật, không thay thế đánh giá pháp lý. |
| Triển khai production | Compose/proxy HTTPS, secret, migration/upgrade, probe và rollback phần ứng dụng. | Chạy trên môi trường gần production. `deploy/server/` hiện thấy README bảo trì và systemd; cần kiểm kê rõ bộ triển khai còn thiếu hoặc ở ngoài repo. |
| Sao lưu và khôi phục | DB/WAL, object storage, khóa mã hóa và VAPID; xác định RPO/RTO cần đạt. | Thử khôi phục trên môi trường tách biệt; chứng minh đọc dữ liệu/giải mã được. Backup hằng ngày, PITR 7 ngày và S3 versioning là yêu cầu gốc, chưa phải bằng chứng đã vận hành (`docs/brief/brief-spa-marketing-2026-10-17.md:301`). |
| Theo dõi và xử lý sự cố | Mất kết nối Zalo, queue kẹt, dead letter, dung lượng, phân vùng, lỗi gửi và lịch nhắc. | Runbook theo từng loại sự cố, cảnh báo thử và người chịu trách nhiệm; giữ công cụ bảo trì phân vùng đã có. |
| Thiết bị và onboarding | Chat/lịch/push trên điện thoại, cài PWA, mất mạng, trở lại từ notification. | UAT thiết bị thật + hướng dẫn chủ spa/nhân viên. Phân biệt PWA nhân viên hiện có và PWA customer mới. |
| Gói cước và giới hạn | Gói thật, cơ sở/user, cờ campaign/kho/customer và hành vi khi tắt gói. | Quyết định Q-18 và kiểm các giới hạn/cờ trên bản phát hành. |
| Pilot và phát hành | Chọn 3–5 spa, dữ liệu đầu vào, hỗ trợ, tiêu chí sự cố và phương án quay lui. | Chủ dự án xác nhận các cổng vận hành và go-live; bằng chứng gắn đúng bản phát hành. |

Q-68 yêu cầu campaign pilot tối thiểu 14 ngày và xác nhận của chủ dự án, không thể thay bằng test tự động (`docs/plan/open-questions.md:74`). Tài liệu hiện giữ S9 go-live chờ cổng này (`docs/plan/reports/s7-phase4-gate.md:5`). Có thể làm việc kỹ thuật trong lúc chờ; nếu muốn phát hành cấu hình không campaign trước thì đó là đề xuất đổi chính sách cổng cần được chủ dự án duyệt rõ, không tự bỏ điều kiện.

## 6. Backlog sau S9 nên ưu tiên thế nào

| Thứ tự đề xuất | Hạng mục | Lý do / điều kiện |
| --- | --- | --- |
| 1 | Customer đặt lịch + lịch của tôi | Hoàn chỉnh vòng khách tự phục vụ trên nền booking hiện có; ưu tiên nếu đây là mục tiêu sản phẩm kế tiếp. |
| 2 | Liệu trình và sổ buổi sử dụng | Gắn với nhu cầu quay lại; cần chốt Q-35, quy tắc cấp/điều chỉnh/hết hạn/hoàn buổi và trừ buổi idempotent khi hoàn thành lịch. Có thể thiết kế độc lập thanh toán nếu chủ dự án chọn phạm vi đó. |
| Theo nhu cầu pilot, có thể lên trước mục 2 | Nhiều cơ sở dùng chung Zalo | Q-27 có phần quyết định nghiệp vụ nhưng còn việc thiết kế/triển khai. Nếu khách pilot cần mô hình này, phải lập nhánh riêng trước khi cam kết bán; màn chọn nhiều cơ sở không giải quyết giới hạn backend. |
| 3 | Zalo OA/ZNS và mở rộng campaign sau PoC | Giảm phụ thuộc kênh không chính thức theo hướng brief; vẫn cần thiết kế adapter, điều kiện sử dụng và chi phí. Ảnh/friend lookup đang hoãn không được tự mở chỉ vì S7 task đã done. |
| 4 | Native cho nhân viên hoặc khách | Chọn từ trở ngại thực tế trên PWA, mức dùng lại và nhu cầu push; không bắt buộc phát triển đồng thời hai app ngay sau S9. |
| Sau khi có mô hình nghiệp vụ | Tích điểm, voucher, thanh toán, POS, FIFO, hoa hồng | Có sổ quyền lợi/sổ tiền, hoàn/hủy và đối soát riêng; không coi sổ kho S8 là hệ thống bán hàng đã hoàn chỉnh. |

Không nên ấn định ngày hoàn tất hoặc số PR của toàn bộ customer lúc này: chưa kiểm được thiết kế artifact, C1 và kênh báo lịch còn mở; luồng Zalo tạo/reset đã chọn nhưng chưa đủ đặc tả triển khai. Nên ước lượng sau CP-0, theo các mốc có thể demo/nghiệm thu.

## 7. Những quyết định cần chốt theo mốc

| Cần chốt | Đề xuất để thảo luận | Mốc cần |
| --- | --- | --- |
| Phạm vi bản customer đầu | Công khai thông tin và liên hệ trước; đặt lịch thật là mốc tiếp theo. | Trước cấp story/task customer. |
| URL customer | Tiếp tục đánh giá `/khach/` trên subdomain từng spa; chỉ chốt sau thử nghiệm routing/worker. | CP-0/CP-1. |
| Thiết kế màn hình | Kiểm kê màn và trạng thái từ artifact; thiếu tài liệu thì dùng wireframe tạm có ghi giả định. | Trước chốt backlog giao diện và nghiệm thu giống mẫu. |
| Xuất bản nội dung | Chủ động xuất bản theo spa/cơ sở/dịch vụ; có quyền thao tác và xem trước. | Trước public API production. |
| Danh tính và khôi phục | C2/C5 chọn account Zalo spa đã kết nối hệ thống tra Zalo khách theo SĐT rồi gửi link tạo/reset; không yêu cầu khách liên kết/nhắn trước. Cần hợp đồng lookup, đăng nhập thường ngày, bí mật link, chọn account và lỗi/hạn mức/mất kết nối. | Hợp đồng danh tính/lookup/gửi link ở CP-0; triển khai trước khi hoàn tất CP-4. |
| Liên kết CRM | C3 đã chọn spa xác nhận lần đầu cho khách cũ; cần quy tắc khách mới, SĐT tái sử dụng, đổi số, gộp hồ sơ và thu hồi phiên. | Trước API dữ liệu cá nhân. |
| Thông báo và thao tác lịch | C4 không tự hủy; phần C5 báo kết quả/đề xuất/nhắc lịch còn mở. Chốt kênh riêng theo cập nhật trên và đặc tả xác nhận giờ đề xuất. | Trước booking customer thật. |
| Server/storage, gói và pilot | Giải quyết phần còn lại Q-04/Q-12/Q-18; Q-01 và Q-68 theo PoC/chủ dự án. | Trước go-live tương ứng. |
| Mặc định kho | Xác nhận hoặc yêu cầu đổi Q-71/Q-73/Q-75/Q-76/Q-77; đặc biệt xuất tay là dùng thêm hay thay cho định mức tự trừ. | Trước bật kho cho spa thật. |

Không đổi trạng thái câu hỏi mở trong lượt báo cáo này. Bản nháp customer đang viết tiếng Anh; khi đưa vào bộ tài liệu nghiệp vụ chính thức nên chuẩn hóa tiếng Việt theo quy ước repo.

## 8. Hồ sơ cần có trước khi giao runner

1. Đồng bộ `sprint-plan.md` về trạng thái S7/S8 bằng bằng chứng cổng và bổ sung customer với trạng thái đề xuất/đã duyệt rõ ràng.
2. Tạo `tasks/S9.md` từ các gói ở mục 5, có phụ thuộc, trách nhiệm chủ dự án và lệnh kiểm chứng cụ thể.
3. Tạo story riêng cho customer portal để không lẫn bộ US-CUS hiện là CRM nhân viên; liệt kê từng API/màn/public-private state.
4. Cập nhật kiến trúc/ADR, ERD và ma trận truy cập cho customer; thiết kế trước đường nối auth, hold và thông báo.
5. Chia các CP phase thành task nhỏ theo chuẩn repo và cấp ID hợp lệ. Chỉ sau đó mới có target đủ điều kiện chạy tự động.

## 9. Nguồn và giới hạn kiểm chứng

- Đọc brief, `CLAUDE.md`, DoD, engineering rules, roadmap, task S7/S8, câu hỏi mở, kiến trúc, mẫu cổng S7, bản nháp customer và các đoạn code dẫn trong báo cáo.
- Git lúc bắt đầu rà soát: HEAD `5417f66e`, detached; ba script workflow sửa dở và bản nháp customer untracked. Báo cáo là snapshot local, không xác nhận trạng thái live của GitHub, runner hay production.
- Artifact UI trong bản nháp chưa được xem trong lượt này; không kết luận độ giống thiết kế hay đủ màn.
- Không chạy test/build/migration ứng dụng vì đây là rà soát tài liệu và viết báo cáo, không sửa code. Trạng thái `done` được mô tả là trạng thái trong bảng task, không là kết quả test mới.
- Đã đối chiếu tài liệu trình duyệt/framework ngày 06/12/2026: MDN `ServiceWorkerContainer.register()` về scope; MDN “Trigger installation from your PWA” về luồng mời cài; Next.js `basePath` về triển khai dưới đường dẫn con. Đây là cơ sở cho task tích hợp cần chứng minh, không là bằng chứng app hiện tại đã chạy đúng hai PWA.

Nguồn công khai để tra cứu:

- MDN scope: `https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register`.
- MDN cài PWA: `https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/How_to/Trigger_install_prompt`.
- Next.js đường dẫn con: `https://nextjs.org/docs/app/api-reference/config/next-config-js/basePath`.
