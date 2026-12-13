# Đưa Jev vào tầng quyết định

> **Bản mới theo wfcoc:** [kế hoạch tích hợp](../docs/plan/workflow/jev-wfcoc-integration-plan.md) và [báo cáo](<Jev wfcoc implementation report.md>) trên dev `ae5eff71`. Không dùng chi phí điều phối Sonnet của luồng cũ làm dự báo tiết kiệm cho wfcoc.

> Cập nhật theo yêu cầu mới: [phương án Jev hai tầng](<Jev two-tier orchestration.md>) đặt bộ quyết định trên cả đường phase → task và task → leader. Báo cáo này giữ nội dung khảo sát và phạm vi MVP ban đầu.

**Khả thi: dùng Jev làm lớp phán đoán ngữ nghĩa hẹp, kết hợp điều phối tất định; không thay toàn bộ leader bằng Jev.** Người dùng đã xác nhận **Jev là sản phẩm của TypeSafe AI**, được giới thiệu trong [bài viết chính thức](https://typesafe.ai/blog/introducing-system-one-models-and-jev). MVP nên chọn task tiếp theo cho `SLOT` từ các ứng viên đã được code xác nhận hợp lệ, giữ nguyên worker và chính sách hiện hành. Runner đã có resume/compact và tự xử lý RED/RERUN, nên không tính chúng thành lợi ích mới. Chỉ mở rộng khi Jev chứng minh giá trị tăng thêm so với phương án chỉ dùng luật, sau chi phí cache, fallback và sửa lại.

*Đối chiếu ngày 12/12/2026; tổng hợp ba ghi chú, cùng HEAD `e6e4bd5d36b058efa364bb612177eb6176b82a0f`. Đây là khuyến nghị, chưa có benchmark spamkt.*

## Jev chọn đáp án, không vận hành coding agent

Tài liệu **chính thức TypeSafe** xác nhận Jev không hội thoại, viết code hay gọi tool. Theo [bài giới thiệu chính thức](https://typesafe.ai/blog/introducing-system-one-models-and-jev), Jev nhận state phi cấu trúc và trả quyết định xác suất có kiểu, không sinh chuỗi văn bản. HTTP `POST /v1/systemone` nhận `model`, `state`, `questions`, trả Choice, Score hoặc Noul: lần lượt là lựa chọn, điểm theo rubric, xác suất đúng/sai. Choice có `choice`, `probabilities`, `confidence`; runner phải tự thực thi. Vì vậy Jev phù hợp chọn giữa các phương án, còn lập kế hoạch mới, debug nhiều bước và giải quyết mâu thuẫn vẫn cần LLM. ([Coding agents](https://docs.typesafe.ai/introduction/coding-agents.md), [API](https://docs.typesafe.ai/api/system-one.md); [capabilities.md:37–46](<../research_notes/Jev điều phối task/capabilities.md#L37-L46>))

**AgentJev-0.6B là dự án riêng**, có weights/API khác; không phải bản self-host chính thức của TypeSafe. **jev-ultrafast** là wrapper Browser Use × TypeSafe: Jev chọn thao tác, LLM khác sinh nội dung nhập. Chưa có bằng chứng TypeSafe phát hành weights hoặc runtime self-host; SDK mở không chứng minh mô hình mở. ([AgentJev](https://github.com/malevrigns/agent-jev), [jev-ultrafast](https://github.com/browser-use/jev-ultrafast); [capabilities.md:13–27](<../research_notes/Jev điều phối task/capabilities.md#L13-L27>))

Tại ngày đối chiếu, `jev-1.14.0` có context mặc định 64k/request, 32k/question; giá **$0,042/triệu input token**, output miễn phí nhưng vẫn có bộ đếm. Không cần GPU cho client gọi API. Chưa có benchmark tiếng Việt hoặc latency từ Việt Nam được xác minh. Chỉ gửi metadata phát triển tối thiểu, không gửi transcript/code đầy đủ, secret hay dữ liệu khách; không suy ra “không train” nghĩa là mặc định không lưu dữ liệu. ([Models chính thức](https://docs.typesafe.ai/models.md); [capabilities.md:42–65](<../research_notes/Jev điều phối task/capabilities.md#L42-L65>))

TypeSafe cũng ghi nhận model yếu ở tính toán, đếm, ngày giờ, đọc gián tiếp; nhạy với context thừa, nội dung adversarial và thứ tự lựa chọn. **Đúng schema không có nghĩa đúng quyết định.** Dependency, test exit code và lịch retry phải tính bằng code; không đưa chúng thành câu hỏi xác suất. ([Giới hạn chính thức](https://docs.typesafe.ai/model-jaggedness.md); [capabilities.md:75–79](<../research_notes/Jev điều phối task/capabilities.md#L75-L79>))

Các con số **nhanh hơn 193,6×, rẻ hơn 444,6×** là kết quả workflow eval **do tác giả phía TypeSafe công bố**; chính bài viết lưu ý mức tăng thuộc phía cao của thực tế, không phải benchmark dispatch coding task. Ví dụ **cộng đồng** Hermes gần nhu cầu hơn, nhưng replay chín commit đều chọn medium, thiếu đối chứng fixed-medium; chưa chứng minh lợi ích riêng của classifier. Không dùng chúng để dự báo tiết kiệm spamkt. ([Bài hãng](https://typesafe.ai/blog/introducing-system-one-models-and-jev), [Hermes lanes — tác giả tự báo cáo](https://github.com/kerpopule/hermes-jev-skills/blob/main/docs/lanes.md); [capabilities.md:77–81](<../research_notes/Jev điều phối task/capabilities.md#L77-L81>), [evaluation.md:13–17](<../research_notes/Jev điều phối task/evaluation.md#L13-L17>))

## Workflow hiện tại đã loại nhiều lượt leader cơ học

Runner đang đỗ đã tick, kiểm hold/busy, xử lý RED/RERUN có giới hạn; `wake_leader` resume cùng hội thoại, chỉ tạo phiên mới khi cần và compact khi context lớn. Khoảng trống còn lại là quyết định ngữ nghĩa: task nào đủ đặc tả, không chồng vùng code, không bị câu hỏi mở chặn. **Không xây lại poll/resume/retry dưới tên Jev.** ([integration.md:15–18,66–71](<../research_notes/Jev điều phối task/integration.md#L66-L71>))

Giữ **trần ba lane**, session lock theo worktree và một implementer/task. Lane chờ task gate không chiếm slot theo luật hiện tại, nhưng footprint/công việc dở vẫn phải xét xung đột. Dispatch tiếp tục qua `cook2-lanes.sh spawn`, kế thừa flow, implementer, model pin và fallback; Jev không đổi risk, complexity hay reviewer ghim. ([integration.md:20–32,47–49](<../research_notes/Jev điều phối task/integration.md#L20-L32>))

**`CLAUDE.md` có thẩm quyền cao hơn các dòng tài liệu cũ:** PR verify nhẹ gồm gen/fmt/lint, thêm migrate/catalog khi chạm schema; task qua cổng nhẹ; sprint mới build/test nặng/E2E. Review và merge vẫn qua script vào `dev`; chỉ chủ dự án merge `dev` sang `main`. Chế độ auto hiện hành xử lý vùng owner/needs-owner qua `--auto R3`, review `high` và security review sạch, không áp dụng câu cũ “R3 luôn chờ owner”. Câu hỏi nghiệp vụ mở không được tự trả lời. ([CLAUDE.md:21–24,74,91](../CLAUDE.md#L21-L24); [integration.md:70–71](<../research_notes/Jev điều phối task/integration.md#L70-L71>))

## MVP chỉ chọn một task SLOT và kiểm lại trước spawn

**Một bộ điều phối duy nhất giữ quyền thực thi.** Cắm adapter sau tick và `auto_respawn_red`, trước `wake_leader`; nạp lại snapshot sau side effect RED/RERUN. Luồng là **event → hard filter → luật/Jev → kiểm lại và reserve → spawn cũ → đối soát → ack**. Leader LLM xử lý ngoại lệ qua đường hiện tại, không có leader song song. Một ứng viên hợp lệ thì luật chọn thẳng; nhiều ứng viên mới cân nhắc Jev so với heuristic ưu tiên → tuổi chờ → task ID. ([integration.md:75–102](<../research_notes/Jev điều phối task/integration.md#L75-L102>))

**Prerequisite là manifest được planner/leader duyệt.** Cần task ID, SHA `origin/dev`, hash task/plan/questions, dependencies, sprint bắt buộc đã đóng, mode coding/prep, blocker và `dispatch_approved`. Footprint gồm write paths/prefix, module/table/page keys, tài nguyên độc quyền; mọi migration giữ chung khóa `migration-journal`. Thiếu footprint không được coi là rỗng; trước plan phải có footprint sơ bộ bảo thủ. Manifest là phép chiếu có phiên bản, không thay bảng task làm nguồn trạng thái chuẩn. Các điều kiện trong văn xuôi phải được chuẩn hóa, không chỉ parse bảng. ([integration.md:15–18,36–56](<../research_notes/Jev điều phối task/integration.md#L36-L56>))

Code lọc dependency, blocker, trạng thái done/paused/claimed, cap, session và xung đột, kể cả lane đang spawn hoặc giữ việc dở. Snapshot chứa revision event/metadata, active reservations và shortlist; đặc trưng ưu tiên/thời lượng/số task mở khóa phải do code tính hoặc lấy từ dữ liệu đã duyệt. Jev chỉ chọn `dispatch:<task_id>` hoặc `abstain`, **mỗi lượt một task**. Output là đề xuất lựa chọn, **không phải shell**, prompt mới, model override hay phép sửa metadata. Executor từ chối ID ngoài allowlist, kiểm lại revision rồi mới hành động. ([integration.md:89–102](<../research_notes/Jev điều phối task/integration.md#L89-L102>))

Trước auto cần khóa dispatch/reservation **toàn repo**, bao phủ cả spawn thủ công. Dưới khóa: kiểm lại snapshot, ghi intent bền bằng `decision_id + task_id + generation`, reserve slot/tài nguyên; nhả khóa trước khởi động dài. Ledger đi `reserved → starting → started|reconciled|failed`. Timeout sau spawn phải đối soát claim, `.spawning`, process và session lock, không retry mù hoặc giải phóng chỉ vì lease hết. Sau mỗi spawn dựng snapshot mới. ([integration.md:104–108](<../research_notes/Jev điều phối task/integration.md#L104-L108>))

**Ack phải theo `event_id + revision`, sau xác nhận side effect**, đồng bộ với tick; result cần generation/ghi atomic. Ack toàn batch hiện tại có thể nuốt FIX/RESULT khi chỉ xử lý SLOT, nên pilot chỉ nhận batch SLOT thuần; mixed batch chờ selective ack. Mở một task chưa xử lý xong cả SLOT; metadata/question/reservation đổi phải kích hoạt xét lại dù candidate list giữ nguyên. Giữ nguyên chủ ý không ack RED. ([integration.md:109–113](<../research_notes/Jev điều phối task/integration.md#L109-L113>))

Fallback rẻ đi theo thứ tự: luật giải được thì dùng luật; không slot thì defer; scorer lỗi/429/timeout, abstain hoặc metadata thiếu thì chuyển phần chưa xử lý về leader, có deadline/backoff hữu hạn. `abstain` không được ack rồi quên. Đóng adapter vẫn để lane chạy và đối soát ledger. Pilot lưu state local của công cụ phát triển: **không cần migration DB ứng dụng**, Redis hay BullMQ sản phẩm. ([integration.md:50,94–102,149–152](<../research_notes/Jev điều phối task/integration.md#L149-L152>))

## Triển khai qua baseline, replay, shadow rồi auto giới hạn

**Baseline:** đo wake thực tế, usage và nguyên nhân còn gọi leader. **Replay:** dựng snapshot trước quyết định, không lộ outcome tương lai; kiểm metadata và đối chiếu rule-only/Jev. **Shadow:** đường cũ thực thi, adapter chỉ log, không spawn/ack; gán nhãn các bất đồng. **Constrained auto:** opt-in task coding đã duyệt, SLOT thuần, đủ manifest và giao thức reservation/idempotency/ack. **Expand:** chỉ sau bằng chứng mới mở nhiều sprint, mixed events rồi PREP/PLAN; FIX mới, quyết định nghiệp vụ và kết quả bất thường vẫn cần leader. ([integration.md:140–158](<../research_notes/Jev điều phối task/integration.md#L140-L158>))

Phân rã đề xuất, chưa phải kế hoạch thực thi được duyệt:

| Task ID | Mô tả và đầu ra |
|---|---|
| `JEV-BASELINE` | Liên kết wake/event/request với raw usage; dựng đối chứng hiện tại. |
| `JEV-MANIFEST` | Chuẩn hóa blocker, footprint, revision và approval; từ chối dữ liệu thiếu. |
| `JEV-RULE-REPLAY` | Bộ lọc và heuristic tất định; replay có tập tune/holdout riêng. |
| `JEV-SHADOW` | Client ghim model, Choice/abstain, ledger quyết định; không side effect. |
| `JEV-DISPATCH-PROTOCOL` | Reservation chung, intent idempotent, selective ack và phục hồi crash. |
| `JEV-SLOT-CANARY` | Auto một task/lượt, kiểm policy, rollback chế độ và đo A/B/C. |
| `JEV-EXPANSION-REVIEW` | Chỉ mở rộng khi đúng, nhanh và rẻ hơn đối chứng. |

Khi triển khai, kiểm chứng phải bao gồm hai sprint tranh slot/tài nguyên, metadata đổi sau snapshot, crash sau spawn trước reply, mixed events và scorer trả ID lạ; xác nhận model/review/gate không đổi. Tận dụng harness hiện có, viết test đỏ trước logic mới. **Phiên này chỉ viết báo cáo, không chạy test/cài đặt/inference.** ([integration.md:171–182](<../research_notes/Jev điều phối task/integration.md#L171-L182>))

## Đo lợi ích tăng thêm của Jev sau cache và rework

So sánh **A = baseline hiện tại**, **B = A + rule-only**, **C = B + Jev**, cùng workload và cổng chất lượng. MVP giữ model worker cố định; nếu thử routing model sau này, thêm fixed-worker/fixed-medium để tách hiệu ứng. Replay/shadow chỉ đo quyết định và overhead; canary/controlled replay với worker thật mới đo được chi phí sửa lại và chất lượng phản thực. ([evaluation.md:83–93](<../research_notes/Jev điều phối task/evaluation.md#L83-L93>))

Ledger tách leader/Jev/worker/reviewer, provider/model, input chưa cache, cache-write theo TTL, cache-read, output, retry và chi phí; dedup request/message ID, không cộng aggregate với detail. Usage thiếu ghi `unknown`. `cook2-usage.py` đã khử trùng khi resume nhưng **`eq` không phải USD**. Tính tiền bằng đơn giá thực theo model/ngày/hợp đồng; resume không bảo đảm cache còn hạn, giảm wake còn có thể làm cache nguội. Thuê bao cần báo riêng tiền biên thực trả và API-equivalent usage. ([evaluation.md:58–80](<../research_notes/Jev điều phối task/evaluation.md#L58-L80>); [Claude caching chính thức](https://platform.claude.com/docs/en/build-with-claude/prompt-caching))

**Chi phí/task đạt chuẩn = tổng leader + Jev + worker + review + retry/rework + compute/hosting + vận hành, chia số task đạt acceptance độc lập.** Lợi ích riêng của Jev là `C_B − C_C`, đồng thời báo so với A; không cộng rework hai lần. Theo dõi wake/task, ready-to-start, acceptance p50/p95, starvation, gate đỏ/reopen/revert, công owner và chi phí tích hợp/hoàn vốn. Chưa có số đo để hứa phần trăm tiết kiệm. ([evaluation.md:64–80](<../research_notes/Jev điều phối task/evaluation.md#L64-L80>))

**Xác suất chưa được hiệu chuẩn trên spamkt.** Choice confidence chỉ biến đổi từ top probability và số lựa chọn, không phải bằng chứng độc lập hay xác suất worker thành công. Nhãn nên là tập task hợp lệ, không bắt buộc trùng lựa chọn leader. Chia dữ liệu theo thời gian/task family; đo reliability, Brier và risk–coverage, lấy mẫu cả ca rất tự tin. Ghim model/question/policy/shortlist, tune threshold riêng rồi kiểm holdout; thay chúng phải đánh giá lại. ([Confidence chính thức](https://docs.typesafe.ai/confidence.md); [evaluation.md:29–50](<../research_notes/Jev điều phối task/evaluation.md#L29-L50>))

**Cổng sau đây chỉ là đề xuất để chốt trước thử nghiệm:** không mất task, dispatch trùng, vượt khóa/cap hoặc bypass policy; cận trên một phía 95% của lỗi chọn trong nhóm auto ≤1%; cận dưới CI 95% của chênh lệch acceptance C−A/C−B ≥−2 điểm phần trăm; p95 tới acceptance không tăng quá 10%; lợi ích ròng so với B và A có cận dưới CI 95% >0. Báo cỡ mẫu và gom theo task/sprint: nhiều tick cùng task không phải nhiều mẫu độc lập. Không đủ bằng chứng thì giữ đường cũ. ([evaluation.md:95–107](<../research_notes/Jev điều phối task/evaluation.md#L95-L107>))

## Kết luận

Quyết định đầu tư nên đặt vào **manifest và giao thức dispatch đo được**, rồi mới mua thêm năng lực phán đoán. Nếu rule-only đạt cùng tiến độ/chất lượng với chi phí thấp hơn, dừng ở B vẫn hoàn thành mục tiêu giảm leader wakeups. Chỉ giữ Jev khi phần ngữ nghĩa còn lại tạo lợi ích ròng quan sát được; quyền thực thi luôn thuộc runner và cổng hiện hành.
