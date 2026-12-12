# Đề xuất Jev hai tầng và chọn model

> **Đã được thay bằng kế hoạch theo wfcoc mới:** [kế hoạch chi tiết](../docs/plan/workflow/jev-wfcoc-integration-plan.md) và [báo cáo tiếng Việt](<Jev wfcoc implementation report.md>) trên `origin/dev` tại `ae5eff71`. Nội dung bên dưới giữ để tham khảo lịch sử; mô tả Sonnet điều phối/role plan gộp không phải baseline wfcoc hiện tại.

**Phương án theo yêu cầu mới:** Jev nằm trên cả hai đường trả kết quả: **phase → task** và **task → leader**. Bình thường runner/controller nhận sự kiện, hỏi Jev khi cần quyết định và thực thi hành động được phép. Session Sonnet cấp trên chỉ chạy khi phải tạo nội dung, sửa kế hoạch hoặc xử lý ngoại lệ.

**Bổ sung:** trước brainstorm và planning của từng task, Jev có vai trò thứ ba là chọn model phù hợp trong danh sách chính sách cho phép. Hai bộ điều phối giảm lượt gọi LLM; bộ chọn model giảm lượng công việc giao cho Opus. Chọn model nhỏ hơn không tự bảo đảm giảm tổng số token.

Đây là đề xuất ngày 12/12/2026, thay phạm vi MVP chỉ chọn SLOT trong [báo cáo ban đầu](<Jev điều phối task.md>). Chưa triển khai hoặc gọi API Jev. Số liệu đối chứng ở [báo cáo usage](<Jev token savings audit.md>).

## 1. Cấu trúc

```text
Chủ dự án → Leader LLM: nhận yêu cầu, lập kế hoạch/giao task ban đầu
                   │
                   ▼
              Task session: chuẩn bị kế hoạch phase và prompt
                   │
                   ▼
              Phase worker: viết code / sửa code
                   │
                   ▼
        Controller nhận phase/review/gate event
                   │
          [Jev tầng phase → task]
                   │
          ┌────────┴───────────┐
          ▼                    ▼
   Controller chạy tiếp    Đánh thức task session
   pipeline đã định nghĩa  khi cần phán đoán/tạo nội dung
          │
          ▼
      Task hoàn thành / bị chặn / cần hỗ trợ
          │
          ▼
        Controller nhận task event
                   │
          [Jev tầng task → leader]
                   │
          ┌────────┴───────────┐
          ▼                    ▼
   Controller điều phối    Đánh thức leader LLM
   các task đã có          khi cần quyết định vượt hợp đồng
```

Hai tầng dùng **cùng client/API Jev, hai hợp đồng quyết định khác nhau**, không cần hai model server hay hai session Jev sống thường trực. Một hệ controller quản lý hai phạm vi trạng thái; runner của target vẫn là nơi giữ quyền thực thi/khóa tương ứng, không tạo thêm leader cạnh tranh.

Các mũi tên là chuyển sự kiện bền, không phải session task/phase phải tự gọi API. Task/phase báo kết quả theo giao thức; controller gọi Jev bên ngoài vòng tool của Sonnet. Vì vậy bước hỏi Jev không tiêu token Sonnet của cấp đang ngủ. Lượt LLM báo kết quả, lập kế hoạch, review, sửa code hoặc nhận escalation vẫn tiêu token như thường.

## 2. Tầng task → leader

### Đầu vào

Sự kiện như `task.completed`, `task.blocked`, `task.needs_fix`, `task.interrupted`, kèm:

- ID task, run/generation và revision trạng thái.
- Artifact/result, SHA và kết quả cổng task đã đối soát bằng code.
- Queue task, task đủ điều kiện, slot, reservation, footprint, blocker/câu hỏi mở.
- Các task sửa đã tồn tại, quan hệ chờ và chính sách merge/model kế thừa.

### Quyết định

| Lựa chọn | Controller thực hiện | Leader LLM |
|---|---|---|
| `ADVANCE_QUEUE` | Đối soát task đã hoàn tất, chọn/mở ứng viên hợp lệ theo manifest | Không gọi |
| `DEFER` | Lưu việc đang chờ và điều kiện đánh thức lại: dependency, slot hoặc thời điểm retry | Không gọi |
| `REOPEN_TASK` | Mở lại đúng task/run theo cơ chế hiện hành và giới hạn retry | Không gọi |
| `JOIN_EXISTING_FIX` | Gắn task bị chặn với task sửa đã tồn tại, nếu quan hệ lỗi được xác nhận | Không gọi |
| `WAKE_LEADER` | Gửi gói ngoại lệ gọn, kèm bằng chứng và câu hỏi cần giải quyết | Gọi |

`ADVANCE_QUEUE` không tự đánh task `done` dựa vào lời báo của worker: trạng thái hoàn tất do code kiểm cổng và bằng chứng. Jev có thể chọn ứng viên trong shortlist; không tự tạo ID task, sửa dependency hoặc trả lời câu hỏi nghiệp vụ mở.

Task sửa **mới** cần nội dung/spec mới thì leader hoặc planner LLM soạn. Mẫu lỗi đã có hợp đồng sửa chuẩn có thể dùng template ở bước mở rộng; không giả định Jev viết được mô tả và kế hoạch sửa.

## 3. Tầng phase → task

Đây là tầng mới nhắm vào ngân sách Sonnet orchestrator của từng task. Controller nhận cả kết quả implementer, review độc lập, verify và task gate; nếu chỉ lọc kết quả implementer mà task vẫn phải chạy mọi bước còn lại thì mức tiết kiệm nhỏ.

### Điều kiện ban đầu

Task session/planner phải lưu kế hoạch có cấu trúc: danh sách phase, thứ tự/phụ thuộc, prompt đã duyệt, tiêu chí nghiệm thu, footprint, chính sách model/reviewer, giới hạn vòng sửa và nhánh artifact. Thiếu prompt hoặc kế hoạch lệch code thì gọi task session để bổ sung.

### Quyết định

| Lựa chọn | Controller thực hiện | Task session Sonnet |
|---|---|---|
| `CONTINUE_PIPELINE` | Chạy bước hợp lệ kế tiếp: verify/chuẩn bị PR/review độc lập/cổng merge | Không gọi |
| `RETURN_FINDINGS` | Chuyển findings đã được kiểm chứng và log tới implementer theo template sửa, trong ngân sách còn lại | Không gọi |
| `RETRY_TRANSIENT` | Retry lỗi hạ tầng đã xác định, theo backoff và bộ đếm hiện hành | Không gọi |
| `START_NEXT_PHASE` | Chạy phase kế tiếp có prompt sẵn sau khi phase trước đủ điều kiện, bao gồm merge đã xác nhận | Không gọi |
| `RUN_TASK_GATE` | Chạy cổng task sau phase cuối; đạt thì phát sự kiện lên tầng task → leader | Không gọi |
| `WAKE_TASK` | Gửi ngoại lệ cho task session: cần đổi kế hoạch, xác minh findings hoặc tạo chỉ dẫn mới | Gọi |

`CONTINUE_PIPELINE` chỉ chọn bước trong máy trạng thái. **Implementer trả exit 0 không đồng nghĩa phase đã xong**: còn kiểm chứng nhẹ, đối chiếu yêu cầu/diff, review độc lập theo vai trò và cổng merge trên đúng SHA.

Reviewer vẫn chạy LLM độc lập như hiện hành. Findings phải có trạng thái được kiểm trên code thật, không chỉ severity do reviewer khai. Nếu chưa có bộ kiểm hoặc agent xác minh độc lập cho findings thì `WAKE_TASK`; MVP không tự gửi mọi nhận xét về implementer và không tự resolve luồng. Các bước đánh giá rủi ro/spec, security/tenant/Zalo review và chọn model tiếp tục theo chính sách hiện hành. Jev không thay reviewer hoặc tự tuyên bố diff sạch.

## 4. Ví dụ một đường chạy không đánh thức hai cấp

```text
Phase A viết code xong
  → Controller xác nhận kết quả + chạy verify nhẹ
  → Jev tầng phase chọn CONTINUE_PIPELINE trong bước cho phép
  → Controller chuẩn bị PR, gọi reviewer độc lập
  → Review sạch, các điều kiện hiện hành đạt
  → Controller qua finish.sh/cổng merge đúng SHA
  → Jev tầng phase chọn START_NEXT_PHASE nếu prompt B đã sẵn
  → Worker phase B chạy
  → Phase cuối hoàn tất, controller chạy task gate
  → Task gate xanh, phát task.completed
  → Jev tầng task chọn ADVANCE_QUEUE
  → Controller mở task tiếp theo
```

Task session và leader không cần thức trên đường thường này. Token worker/reviewer vẫn còn. Mọi kiểm chứng, review và merge bắt buộc đều có executor cụ thể; không coi Jev trả lựa chọn là đã thực hiện chúng.

Nếu review nêu xung đột đặc tả chưa rõ: tầng phase chọn `WAKE_TASK`. Task session xử lý được thì trả kế hoạch/contract cập nhật rồi đỗ. Chỉ khi cần thay đổi ở cấp sprint hoặc thiếu quyết định của chủ dự án mới phát sự kiện cho tầng task → leader. Không để hai tầng tự đẩy qua lại cùng một ngoại lệ.

## 5. Những chỗ cần thay đổi trong repo

| Đường hiện có | Bằng chứng | Thay đổi đề xuất |
|---|---|---|
| Task báo kết quả, runner đóng lane | `scripts/cook2-runner.sh:1064–1086` | Controller xử lý task event trước đường đánh thức leader; vẫn đối soát vòng đời lane đúng kết quả |
| Sự kiện leader-tick đánh thức leader | `scripts/cook2-runner.sh:967–981` | Gọi quyết định tầng task → leader trước `wake_leader`, giữ RED/RERUN tự động hiện có |
| Implementer trả JSON và exit code | `scripts/workflow-stable/phase.sh:126–133,208–237` | Bổ sung adapter phát phase event có cấu trúc sau helper, không phải gọi Jev cho mỗi log hoặc mỗi vòng auto-fix đang có |
| Handoff mở session phase kế tiếp | `scripts/workflow-stable/handoff.sh:12–15`, `scripts/cook2-runner.sh:1022–1028` | Handoff điều khiển được controller xử lý trước khi quyết định có cần tạo phiên task mới |
| Review và cổng merge | `scripts/workflow-stable/finish.sh:13–24,99–120` | Controller truyền artifact và SHA đúng hợp đồng, giữ cổng merge hiện tại |

### Điểm bắt buộc để không tốn Sonnet ngoài ý muốn

**Không đặt lời gọi Jev trong một tool call của session task đang chờ phase.** Nếu phase trả `tool_result` rồi Claude tự tiếp tục, Sonnet đã thức trước khi Jev lọc được sự kiện.

Cần một chế độ chờ controller riêng, ví dụ state `waiting_controller`, khác với `COOK_RESULT: stopped`. Hiện lane trả `stopped` sẽ bị đóng và nhả slot/tài nguyên (`cook2-runner.sh:1067–1072`); handoff lại chủ động rotate phiên. Không dùng hai marker hiện có để giả lập task ngủ chờ Jev. Controller phải chạy job/helper độc lập với lượt LLM, lưu job handle bền và chỉ chuyển session/task về hoạt động khi có escalation. Luật slot khi chờ gate vẫn giữ nguyên, không giữ slot tùy tiện vì còn context.

## 6. Giao thức quyết định và thực thi

Hai request Jev đều có dạng **state + tập hành động hợp lệ đã được code tính**. Jev trả một Choice, xác suất và confidence; controller tạo decision ID, timestamp và các trường thực thi, không yêu cầu Jev sinh chuỗi tùy ý.

Tối thiểu cần:

- `event_id`, `scope`, `task_id`, `phase_id`, `run_id`, `generation`, `state_revision`, `head_sha` và đường dẫn artifact.
- Event ghi atomic trước khi xử lý; quyết định được ghi vào ledger trước side effect; ack theo event/revision sau khi side effect đã xác nhận.
- Task không có hơn một bộ điều khiển ghi trạng thái; shared dispatch reservation vẫn chịu cap ba lane và footprint/migration lock.
- Result từ run/SHA cũ không được tác động run hiện tại. Khi timeout sau spawn/merge phải đối soát thực tế trước retry.
- Ngân sách retry và sửa dùng bộ đếm hiện hành, không reset vì đổi tầng hoặc đổi session.
- Confidence chỉ là một tín hiệu đã hiệu chuẩn trên mẫu riêng; không dùng nó thay bằng chứng test, dependency, review hoặc trạng thái merge.
- Jev lỗi/abstain/không đủ dữ liệu: fallback đúng **một cấp** (`WAKE_TASK` hoặc `WAKE_LEADER`), khử trùng cùng ngoại lệ. Khi cấp trên đang busy, xếp hàng; không mở phiên thứ hai.
- `DEFER` luôn có điều kiện xét lại bền. Không ack rồi quên một task đang chờ.

State và ledger có thể lưu dưới `.cook2/` cho MVP, không cần bảng hay migration DB sản phẩm. Đây là lớp điều phối công cụ phát triển; không đưa dữ liệu khách, phiên Zalo hoặc secret vào snapshot.

## 7. Triển khai và đo hiệu quả

1. **Contract và log:** chuẩn hóa task/phase/review/gate events, manifest và usage hai tầng. Chạy shadow trên cả hai đường, chưa thay đổi hành động hiện tại.
2. **Tầng task → leader:** cho phép xử lý các sự kiện đơn giản và mở task có manifest; giữ ngoại lệ cần nội dung mới cho LLM.
3. **Tầng phase → task, đường sạch:** phase trả thành công → pipeline review/merge đúng luật → phase kế tiếp có prompt sẵn → task gate. Chỉ bật khi helper review/spec/risk có đầu ra kiểm được và executor đủ các bước.
4. **Tầng phase → task, vòng sửa:** lỗi hạ tầng hoặc findings đã xác minh → template sửa cho worker. Findings chưa rõ, hết ngân sách hoặc đổi spec → task session.

Đo riêng từng tầng: sự kiện nhận, lần Jev gọi, lần Sonnet tránh được, usage Jev thật, fallback, số worker/review bị làm lại và chi phí/task đạt chuẩn. So với runner hiện tại và runner chỉ dùng luật; không cộng hai lần usage chung một request.

### Kỳ vọng dựa trên audit

- Tầng task → leader: nhóm dispatch lịch sử có ngân sách **6,23 triệu token Sonnet**, chưa phải tiết kiệm đã đạt.
- Tầng phase → task: các orchestrator của 17 task done có **200,86 triệu token**; đây là **vùng ngân sách để phân loại tiếp**, không phải toàn bộ phần có thể thay. Dữ liệu hiện chưa tách usage theo từng callback phase/review/gate, nên chưa có phần trăm tiết kiệm thực chứng cho tầng mới.
- Lợi ích của hai tầng không lấy bằng cách cộng “giảm 99%” ở mỗi tầng. Chỉ cộng token Sonnet thật sự tránh được ở hai phạm vi không trùng, rồi tính thêm Jev, fallback, cache thay đổi và rework.

**Đề xuất chốt:** Jev là bộ chọn hành động mặc định ở hai điểm trả kết quả, đồng thời chọn model brainstorm/planning theo §8; controller giữ trạng thái và làm việc cơ học; LLM leader/task xử lý ngoại lệ và tạo nội dung khi cần. Để đạt mục tiêu token, phần cần xây quan trọng nhất là đường tiếp tục pipeline ngoài session LLM, không chỉ thêm một HTTP call.

## 8. Vai trò thứ ba: chọn model brainstorm và planning

### Hiện trạng đã kiểm trên code

- `scripts/workflow-stable/models.json:29–35`: role `plan` gộp brainstorm, kế hoạch và prompt phase; low/medium dùng Sonnet, high dùng Opus. Không phải mọi task hiện đều bắt buộc Opus.
- `.claude/skills/workflow-stable/ref/6.1-6.2-plan.md:9–20`: task chọn complexity trước brainstorm; R3, định danh/gộp khách, mã hóa/khóa, phiên Zalo, hàng đợi gửi hoặc thiết kế chưa rõ là dấu hiệu high. Brainstorm và planning hiện dùng **cùng agent, cùng model**.
- `scripts/workflow-stable/model.py:79–85,116–128`: model bắt buộc theo role/complexity, thẻ `plan` phải khớp state. Hook model kiểm lời gọi agent. Không thể chỉ truyền `model=sonnet` cho một task high rồi kỳ vọng policy tự chấp nhận.
- `models.json:47–55`: full OpenCode hiện ghim planner ở tier opus, ánh xạ sang model của provider; cần xử lý đường này nếu bật routing cho full OpenCode, không chỉ đường Claude.

### Luồng chọn mới

```text
Task đủ điều kiện
  → Controller dựng task brief và tín hiệu từ code/manifest
  → Jev chọn model brainstorm trong tập được policy cho phép
  → Brainstorm bằng model đã chọn
  → Ghi kết quả: hướng đã chọn, phần chưa rõ, phạm vi, bất biến, bằng chứng code
  → Jev chọn model planning với thông tin mới này
  → Planning + prompt phase bằng model đã chọn
  → Kiểm chất lượng kế hoạch theo luật hiện hành
  → Controller chạy các phase; hai tầng callback hoạt động như ở trên
```

Quyết định planning nên được cập nhật **sau** brainstorm, không cố đoán độ khó planning chỉ từ tiêu đề task. Task có hợp đồng đã rõ có thể reuse một route cho cả hai bước; nếu cùng model, cho cùng agent tiếp tục như hiện tại để tránh nạp lại tài liệu. Đổi model thì truyền artifact/bằng chứng đã có và phần cần giải, không bắt đầu nghiên cứu lại từ đầu.

### Chính sách đề xuất

Đây là **đề xuất sửa chính sách**, chưa phải các ngoại lệ đã được workflow hiện tại cho phép:

**Bổ sung pool model tiết kiệm:** có thể dùng `gpt-6.1-sol` qua backend OpenCode cho brainstorm hẹp, khi task có đặc tả rõ và mẫu code đã biết. Dự án đã có lane ghi model này với provider `xingchi` (ví dụ `.cook2/lanes/S15-14-state/oc-model`); điều đó chứng minh đường worker từng được cấu hình, chưa chứng minh chất lượng brainstorm hoặc giá rẻ hơn Sonnet. Chỉ xếp SOL vào nhóm tiết kiệm sau khi đối chiếu giá provider/gói thuê bao và tổng công làm lại.

| Hình dạng công việc | Brainstorm đề xuất | Planning đề xuất |
|---|---|---|
| Chỉnh UI nhỏ, tài liệu rõ phạm vi, sửa lỗi đã tái hiện và biết nguyên nhân, CRUD theo mẫu đã kiểm | SOL nếu đã đạt bộ đánh giá của nhóm task; nếu không thì Sonnet | SOL nếu chỉ triển khai hợp đồng sẵn và đã đạt bộ đánh giá; nếu không thì Sonnet |
| Query/test/migration theo cơ chế đã có, không cần quyết định thiết kế mới | Sonnet nếu policy cho phép | Sonnet nếu hợp đồng và bằng chứng đủ |
| Hướng xử lý rõ nhưng kế hoạch cần phối hợp nhiều thành phần nhạy cảm | Sonnet nếu policy cho phép | Opus |
| Thiết kế mới/chưa rõ, thay cơ chế định danh, cách ly, mã hóa, khóa hoặc độ bền thông điệp | Opus | Opus |
| Sonnet không đáp ứng kiểm chất lượng kế hoạch, cần lập luận bổ sung | Giữ artifact đã đạt | Nâng riêng phần planning cần thiết lên Opus |

Không gắn một lựa chọn model cho cả vòng đời task: brainstorm, planning, implement và review là các chi phí khác nhau. Router này chỉ có thẩm quyền ở hai bước đầu; không đổi model worker/reviewer một cách gián tiếp.

Giữ các trường hợp Opus bắt buộc thành **sàn model được kiểm bằng code**. Jev chỉ chọn trong allowlist còn lại. Nếu muốn cho phép Sonnet ở một nhóm task đang bị xếp high/R3 vì tiêu chí quá rộng, cần viết ngoại lệ theo bản chất công việc trong chính sách; không sửa complexity/risk của task để lách hook. Model reviewer ghim và các yêu cầu kiểm chứng giữ theo hợp đồng hiện hành.

### Dữ liệu Jev cần và kết quả

Snapshot gọn gồm task/spec đã chốt, tiêu chí xong, loại thay đổi, module/đường nối, mẫu code có thật, quyết định thiết kế đã có, độ mới của giải pháp, điều chưa rõ, lịch sử thất bại có liên quan. Controller có thể lấy file/metadata đã biết bằng code; thiếu dữ liệu ngữ nghĩa cần điều tra thì dùng một lượt discovery ngắn theo policy, không mở Opus chỉ để hỏi nên dùng model nào.

Hai câu hỏi Choice được dùng ở đúng thời điểm:

- Trước brainstorm: model nào đủ để khảo sát và chọn hướng cho task này?
- Sau brainstorm: model nào đủ để chuyển hướng đã chọn thành kế hoạch thực thi đầy đủ?

Các lựa chọn là các **route model/backend** được phép cho stage, ví dụ `sol_opencode`, `sonnet_claude`, `opus_claude` hoặc `insufficient_context`. Mỗi route ánh xạ bằng cấu hình tới model/provider/version cụ thể. `insufficient_context` dẫn tới bổ sung dữ liệu hoặc dùng route mặc định hiện hành; câu hỏi nghiệp vụ còn mở vẫn phải chờ quyết định đúng thẩm quyền, không coi việc đổi lên Opus là đã giải quyết.

SOL phù hợp thử trước với brainstorm hẹp: xác định nơi sửa từ file đã biết, đối chiếu vài phương án theo mẫu có thật, liệt kê tác động/test và soạn hướng xử lý ngắn. Task yêu cầu phát hiện cơ chế mới, quyết định kiến trúc hoặc lập luận sâu về bất biến không đưa xuống SOL chỉ vì giá. Cùng một task có thể dùng **SOL brainstorm → Sonnet planning**, hoặc SOL cho cả hai bước sau khi đã có bằng chứng chất lượng; không mặc định mọi output SOL cần thêm một lượt Sonnet đọc lại nếu không có yêu cầu kiểm nội dung tương ứng.

Controller lưu model thực tế, task/brief/artifact hash, revision policy, model Jev và confidence. Không dùng một ngưỡng confidence tự đặt như bảo đảm Sonnet sẽ làm đúng; hiệu chuẩn trên nhóm task riêng và ghi những ca chọn sai.

### Nâng model có mục tiêu

Model tiết kiệm không đạt kiểm chất lượng thì phân loại nguyên nhân trước: thiếu dữ liệu/spec khác với thiếu năng lực model. Có thể nâng SOL lên Sonnet hoặc thẳng Opus khi đặc điểm công việc đòi hỏi, không bắt task phải thất bại ở mọi bậc. Nếu cần model mạnh hơn, chỉ giao phần chưa giải được cùng findings, không tự chạy lại cả brainstorm và planning. Không hạ model qua lại nhiều lần và không reset ngân sách vòng sửa.

Kế hoạch vẫn phải có phạm vi, bằng chứng `file:dòng`, phase nhỏ, test/phân quyền cần thiết và prompt tự đủ ý. Kiểm cấu trúc bằng code không thay thế kiểm nội dung; giữ bước đánh giá chất lượng theo workflow. Jev lựa chọn model không phải Jev tự duyệt kế hoạch.

### Điểm tích hợp và phép đo

Cần thay đồng bộ `models.json`, resolver `model.py`, phần kiểm model trong `.claude/hooks/guard.py` và hướng dẫn brainstorm/planning. Tách stage một cách minh bạch thay cho role `plan` gộp hiện tại; quyết định route phải gắn đúng task/stage/revision để hook kiểm được. Các file chính sách phải sửa qua luồng thay đổi chính sách riêng, không sửa trong session cook đang chạy.

Route SOL cần executor brainstorm/planning chạy qua backend hỗ trợ model đó và trả cùng hợp đồng artifact/usage. Không thể truyền `model=sol` vào lời gọi Claude Agent chỉ nhận các model của Claude. Không dùng override model OpenCode toàn luồng để chọn riêng brainstorm, vì có thể vô tình đổi model implement/review. Prompt của route tiết kiệm vẫn phải tuân thủ việc đọc CLAUDE.md, skill bắt buộc và kiểm code thật; phần giảm là context thừa và phạm vi suy luận, không bỏ bằng chứng bắt buộc.

Đối chứng gồm policy hiện tại, Sonnet-first có luật và Jev router. Đo riêng brainstorm/planning: lượng token Opus thay thế, tổng token mọi model, cache, chi phí API-equivalent, lần nâng model, chất lượng kế hoạch và vòng sửa ở worker về sau. Nếu Sonnet-first cố định đạt cùng chất lượng với chi phí thấp hơn thì router không có lợi ích tăng thêm ở nhóm đó.

Audit trước mới gộp usage agent con, chưa tách đủ brainstorm/planning. Vì vậy **chưa gán phần trăm tiết kiệm Opus từ tổng usage reviewer/implementer**. Tiết kiệm ngân sách Opus không đồng nghĩa tổng token giảm: cần tính thêm lượt Sonnet, Jev, cache khi đổi model và công làm lại.
