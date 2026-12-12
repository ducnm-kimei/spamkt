# Áp dụng Jev vào wfcoc trên dev mới nhất

**Bản chốt trước triển khai:** [jev-wfcoc-final-plan.md](../docs/plan/workflow/jev-wfcoc-final-plan.md), version **v1.2: điều phối + chọn model + context phase/đánh thức task/sửa plan**, đối chiếu checkout `3006c985`. Đây là đầu mối triển khai; các mục dưới giữ phân tích và chi tiết thử nghiệm.

**Kết luận:** giữ `wfcoc` làm nền; **Jev vừa quyết định điều phối công việc, vừa đánh giá task để chọn model**. Jev chọn task/job/phase chạy tiếp, chuyển sửa, chờ hoặc gọi cấp trên; đồng thời chọn hoặc tái sử dụng model của task. Controller/router kiểm điều kiện và thực thi, không thay Jev quyết định ngữ nghĩa. DeepSeek xử lý ngoại lệ cần tạo nội dung. Đo riêng từng lợi ích rồi đo kết hợp toàn luồng.

Kế hoạch triển khai chi tiết bằng tiếng Anh: [jev-wfcoc-integration-plan.md](../docs/plan/workflow/jev-wfcoc-integration-plan.md).

**Đã sửa thứ tự theo mô tả của chủ dự án:** sprint khởi động leader trước → leader giao agent brainstorm/planning cho các task → kế hoạch xong và được leader cho chạy → mới mở session task → task mở phase. Kế hoạch kiểm chứng token riêng: [jev-wfcoc-token-experiment.md](../docs/plan/workflow/jev-wfcoc-token-experiment.md).

**Phạm vi mới nhất:** Jev **đánh giá task và chọn model phù hợp cho task**, gồm model code chính để các phase/lượt sửa thường kế thừa, không gọi lại Jev mỗi lần mở phase. Danh sách và ràng buộc chính thức: [jev-model-catalog.md](../docs/plan/workflow/jev-model-catalog.md). Catalog có bảy route, sáu route code; Haiku không viết code, SOL OpenAI là ứng viên thường, SOL xingchiapi là dự phòng cuối khi các route code thường hợp lệ hết hạn mức.

## 1. Đã lấy dev và đọc những gì?

- Lần rà soát ban đầu đã chạy `git fetch origin dev`, đối chiếu wfcoc tại **`ae5eff71999258b3282a1bfab08e26b8afa40eb2`**. Khi chốt plan, checkout và local `origin/dev` cùng ở **`3006c985909f98189d3464620c742f6ea4064727`**; diff các đường workflow/router/runner từ mốc cũ không có thay đổi.
- Có PR **#1827** thêm wfcoc (`e6e4bd5d`) và **#1833** sửa base nhánh cũ (`ae5eff71`).
- Đã đọc tài liệu/skill wfcoc, `policy.json`, `router.py`, `dispatch.sh`, `phase-wfcoc.sh`, addendum, test; đối chiếu runner, OpenCode backend, artifact/sandbox, leader-tick, lane và luồng handoff/cleanup.
- Đã chạy **`TMPDIR=/tmp/opencode make wfcoc-test`**: **20 test router + 11 kiểm tra dispatch + 9 kiểm tra wrapper đều pass**, mã thoát 0. Đây là kiểm tra helper với fake CLI, không phải benchmark model thật.

## 2. Những điểm phải sửa lại so với đề xuất trước

| Nội dung | wfcoc hiện tại | Hệ quả cho Jev |
|---|---|---|
| Leader/task điều phối | DeepSeek Flash qua OpenCode | Giảm lượt điều phối sẽ tiết kiệm token/quota Flash, không mặc định là Sonnet. |
| Brainstorm | Low/medium Sonnet; high Opus; dự phòng GLM | Jev có thể chọn profile tiết kiệm nếu policy mới cho phép và đã đủ bằng chứng chất lượng. |
| Planning | Sonnet ở **mọi** độ phức tạp, dự phòng GLM | Không cần tách lại role gộp như báo cáo cũ; cũng không tính đây là tiết kiệm Opus mới. |
| Chọn model | Router tất định đã có | Mở rộng router, không thay bằng một bộ chọn model tự do. |
| Code | UI/logic low-medium Flash; logic high Sonnet; Opus từ vòng sửa thứ 2 | Đề xuất mới cho Jev chọn trong pool code đã duyệt; giữ các sàn model bắt buộc và không tự nâng chỉ vì R3. |
| Review | R0–R2 Sonnet; R3/reviewer ghim Opus, không hạ | Để Jev điều phối lượt review, không dùng Jev thay reviewer hoặc tự cho qua cổng. |
| SOL | Chưa có trong provider policy wfcoc | Cần route/backend/provider hợp lệ và benchmark riêng. Cấu hình SOL ở lane cũ không chứng minh wfcoc đã hỗ trợ nó như ứng viên thường. |

Nguồn: `scripts/wfcoc/policy.json:3–44`, `scripts/wfcoc/router.py:108–190`, `scripts/workflow-stable/oc-backend.sh:53–87`.

## 3. Kiến trúc đề xuất

```text
Sprint bắt đầu
    → LEADER nhận việc, giao queue/brief
    → JEV: quyết định bước tiếp + task đích + model cần chọn/tái sử dụng
    → CONTROLLER/ROUTER kiểm và thực thi
         ├─ agent brainstorm/planning
         ├─ session task / phase writer / sửa đã xác minh
         ├─ review / verify / gate
         └─ gọi leader/task khi cần hoặc báo cáo kế hoạch sẵn sàng
    → KẾT QUẢ / TRẠNG THÁI → quay lại JEV quyết định tiếp
```

Planning vẫn diễn ra trước session task. Kế hoạch hoàn chỉnh được báo tổng hợp cho leader để cho thực thi; sau đó Jev chọn task đủ điều kiện để mở và điều phối các bước tiếp. Model code được đánh giá ở cấp task và phase kế thừa.

**Kế thừa model không có nghĩa bỏ Jev điều phối phase.** Khi phase/task báo kết quả, Jev vẫn có thể cần chọn hành động tiếp theo, nhưng không phải đánh giá lại model. Hai loại quyết định phải được ghi metric riêng.

Leader khởi động và lượt xác nhận kế hoạch vẫn được tính token ở cả baseline lẫn luồng Jev. Jev không thay bước nhận việc/chia việc ban đầu và không đẩy brainstorm/planning ban đầu xuống session task. Ba nhóm chức năng dùng chung client/API; thêm hợp đồng kết quả agent planning → leader vào controller cấp leader. Một hành động hợp lệ duy nhất thì code làm trực tiếp.

Thử chọn model có thể làm trước khi xây controller callback: leader vẫn gọi dispatch và nhận kết quả như cũ, dispatch chọn profile nội bộ. Thử nghiệm đó chỉ đo thay model và phí Jev, chưa nhận là đã tránh được lượt leader. Sau khi job chạy độc lập với session mới thử việc giảm lượt gọi lại leader.

## 4. Cách chọn model cho hợp lý

### Pool theo danh sách chủ dự án

| Model | Nguồn / backend | Code |
|---|---|---|
| DeepSeek Flash | OpenCode Go / OpenCode | Có |
| GLM 5.3 | OpenCode Go / OpenCode | Có; có thể là primary sau đánh giá, không chỉ fallback |
| GPT-6.1 SOL | OpenAI / OpenCode | Có |
| GPT-6.1-SOL | xingchiapi / OpenCode | Chỉ dự phòng cuối khi các route code thường hợp lệ đã hết hạn mức |
| Haiku 5.5 | Claude | Không |
| Sonnet 5.5 | Claude | Có |
| Opus 5.5 | Claude | Có; giữ trường hợp bắt buộc hiện hành |

Role cụ thể còn phải thỏa chính sách và đánh giá chất lượng. Haiku không mặc định được giao mọi loại planning/review. Nguồn OpenAI và xingchi phải tách credential/quota/chi phí; tên model giống nhau không được làm lẫn route. Giá thực trả và token của từng nguồn cần ghi riêng.

Jev chọn **profile ID** do policy cấp, ví dụ `brainstorm_economy_sol`, không tự tạo model/provider hay sửa risk/complexity. `router.py` kiểm đúng stage/task/policy rồi mới trả cấu hình thực thi. Không dùng `WFC_MODEL`/`WFC_PROVIDER` làm đường adaptive vì đây là override của chủ dự án và sẽ xóa thứ tự fallback.

### Ví dụ luồng

| Task | Brainstorm đề xuất sau khi profile đạt đánh giá | Planning |
|---|---|---|
| UI nhỏ, tài liệu triển khai, CRUD theo mẫu rõ | Flash hoặc SOL | Sonnet; model tiết kiệm chỉ khi planning đã được đánh giá riêng |
| Có mẫu nhưng liên quan nhiều module | Sonnet hoặc profile tiết kiệm đủ điều kiện | Sonnet |
| Thiết kế mới/định danh/cách ly/khóa/độ bền tin | Giữ Opus theo policy hiện tại | Sonnet theo wfcoc; phần chưa giải được xử lý qua ngoại lệ hoặc thay đổi policy rõ ràng |

Một task high vì phạm vi rộng nhưng hợp đồng đã chốt có thể là ứng viên tiết kiệm sau này. Muốn bật phải có ngoại lệ policy minh bạch và số đo; không đổi nhãn thành medium chỉ để gọi model rẻ.

Chọn planning sau khi có brainstorm. Hai helper hiện chạy process mới, nên kế hoạch chỉ hứa tái sử dụng artifact và bằng chứng gọn, không hứa tái sử dụng hội thoại model. Phân biệt thiếu năng lực model, hết quota và thiếu đặc tả: ba loại này không được gộp thành “đổi model rồi thử lại”.

## 5. Hai tầng trả kết quả cần thêm gì?

### Agent brainstorm/planning → Jev → leader trong giai đoạn chuẩn bị

Leader giao sẵn queue/brief. Kết quả agent được đối soát; job planning tiếp theo đã có hợp đồng thì controller chạy tiếp, thiếu chỉ dẫn hoặc kế hoạch mâu thuẫn thì gọi leader. Khi toàn bộ batch kế hoạch được giao đã có artifact/prompt hợp lệ, gửi **một báo cáo tổng hợp** cho leader. Chỉ sau khi leader cho thực thi mới mở session task. Đây là hợp đồng cần kiểm trong controller, không phải khẳng định runner hiện đã có cổng all-task-plan-ready bằng code.

### Task → Jev → leader

Cắm sau `leader-tick` và xử lý cơ học RED/RERUN, trước `wake_leader` (`cook2-runner.sh:967–982`). Jev chọn mở task hợp lệ, hoãn theo điều kiện, tiếp tục task đã có, ghép vào task sửa tồn tại hoặc chuyển ngoại lệ cho leader.

Hiện `leader-tick --ack` xác nhận cả batch. Cần ack từng sự kiện để xử lý SLOT không làm mất FIX/LOCK đang chờ trong cùng batch. Dependency, slot, footprint, câu hỏi mở và PREP/OPEN vẫn do code kiểm; thiếu footprint thì gọi coordinator, không đoán.

### Phase → Jev → task

Cần controller nhận cả **kết quả code, review, verify và gate**. Nếu phase vẫn trả tool result vào session DeepSeek đang chờ thì session có thể chạy tiếp trước Jev; chỉ thêm HTTP call sẽ không tránh được lượt điều phối đó.

Hiện wfcoc yêu cầu chờ helper xong trước handoff; đóng process group của session có thể dừng helper. Lane `stopped` bị đóng, còn handoff mở phiên kế tiếp. Vì thế phải có:

1. Job do controller sở hữu, độc lập với vòng model.
2. Trạng thái chờ riêng, không giả lập bằng `stopped`.
3. Result/manifest có cấu trúc và kiểm SHA/revision.
4. Bằng chứng review/spec/risk/verify đầy đủ trước khi chạy tiếp hoặc merge.
5. Tiếp tục/khôi phục job sau restart, không spawn hoặc merge trùng.

Implementer trả exit 0 chưa phải phase hoàn tất. Nếu chưa có executor cho một bước đánh giá nội dung mà coordinator hiện đang làm, phải gọi coordinator cho bước đó, không âm thầm bỏ kiểm tra để đạt số token đẹp.

## 6. Kế hoạch triển khai theo đợt

| Đợt | Việc chính | Đầu ra kiểm được |
|---|---|---|
| **A — baseline và hợp đồng** | Usage/receipt theo role-stage-attempt; event schema, manifest và ledger | Đo được wfcoc thật; phân biệt quota, test đỏ, hết vòng sửa, exit 75; không đếm trùng |
| **B — client và model router** | Client Jev; profile allowlist; router kiểm quyết định; Flash/SOL shadow | Jev chọn profile nhưng không vượt policy; thiếu API vẫn chạy baseline |
| **C — kết quả về leader** | Chặn task result; thêm job planning độc lập, kết quả agent và báo cáo plan-ready theo đợt phù hợp | Leader vẫn khởi động trước; không mở task trước khi kế hoạch đạt và leader cho chạy; không mất sự kiện |
| **D — phase → task** | Job ownership, trạng thái chờ, callback và pipeline đường sạch | Phase thường chạy nối tiếp mà không mở task coordinator; review/cổng vẫn đủ |
| **E — vòng sửa và canary** | Findings đã xác minh, template sửa, giới hạn retry; bật từng scope | Không reset ngân sách, không sửa theo findings chưa kiểm; đo tổng chi phí/task đạt chuẩn |

Plan chi tiết chia thành **JEV-01A đến JEV-10**, bổ sung **JEV-07C** cho kết quả planning và cổng kế hoạch, có file dự kiến, dependency và tiêu chí nghiệm thu. Đợt D là phần thay đổi vòng đời lớn nhất; không nên triển khai bằng một patch nhỏ thêm lời gọi API vào runner.

## 7. Cách bật, đối chứng và hoàn tác

Đề xuất cấu hình mới **chưa được triển khai**: `off / shadow / active`, scope `model / code_model / planning_return / leader / phase`. Kết quả planning và task dùng controller cấp leader nhưng tách hợp đồng/metric. Mặc định off; thử model planning/code riêng trước, sau đó job planning độc lập/kết quả về leader, tiếp đến phase đường sạch và vòng sửa.

Đối chứng tách ba thí nghiệm. **M0/M1/M2:** cùng leader và đường trả kết quả, chỉ đổi cách chọn model brainstorm/planning. **C0/C1/C2:** cùng plan/test/review, chỉ đổi cách chọn writer giữa router cũ, luật thuần và Jev trên cùng pool. **O0/O1/O2:** giữ model cố định, chỉ đổi giữa callback hiện tại, controller/luật thuần và cùng controller cộng Jev. Nhờ vậy không nhầm lợi ích của đổi model hoặc thêm controller thành lợi ích riêng của Jev.

Đo tổng token theo backend, cache, quota, phí thực trả hoặc API-equivalent, lượt Jev, escalation, chất lượng kế hoạch, sửa lại ở worker và thời gian hoàn thành. Đếm lượt khởi động leader, lượt duyệt kế hoạch và lượt callback riêng. Các mẫu pilot nhỏ dùng để quyết định hướng mở rộng, không chứng minh được tỷ lệ lỗi hiếm.

Hoàn tác bằng tắt adaptive decision rồi drain/adopt job về **wfcoc thường**. Không dùng `WFC_FLOW=0 make wf` làm nút tắt Jev: lệnh đó chuyển nền về full Claude và đổi cả model/chi phí. Không đóng helper đang chạy chỉ để chuyển mode.

## 8. Kết luận về tiết kiệm

Số S15 cũ **6,23 triệu token dispatch / 200,86 triệu token task orchestrator** là baseline của luồng trước, không áp thành phần trăm tiết kiệm trên wfcoc. Wfcoc đã chuyển điều phối sang Flash và planning high về Sonnet.

Lợi ích mới cần chứng minh nằm ở:

- Bớt lượt Flash đọc quy trình/log để làm hành động có hợp đồng.
- Bớt lượt brainstorm Sonnet/Opus nhờ profile Flash/SOL đủ chất lượng.
- Jev đánh giá đúng task để chọn writer chính phù hợp, tránh dùng model đắt không cần thiết hoặc sửa nhiều bằng model không phù hợp; các phase kế thừa, chỉ đánh giá lại khi có thay đổi đáng kể.
- Bớt handoff, đọc context lại và công làm lại nhờ artifact/manifest tốt.

**Đề xuất chốt:** giữ wfcoc và router hiện có, thêm controller + ba nhóm chức năng Jev, triển khai từng scope có số đo. Chưa có cơ sở để cam kết phần trăm tiết kiệm mới trước khi có baseline usage wfcoc và benchmark các profile.

Phiên này đã cập nhật kế hoạch/báo cáo và kiểm tra helper hiện hành. Chưa triển khai Jev, chạy model thật hoặc mở task/PR vận hành.

## 9. Pilot cụ thể để kiểm kết quả tối ưu token

### Bước 1 — Gắn đồng hồ đo, giữ nguyên hành vi

Mỗi lượt model ghi receipt theo sprint/task/stage/model thực tế; tách leader, brainstorm, planning, task coordinator, phase, reviewer và Jev. Giữ cache-read/write riêng, không đếm trùng reasoning/output. Không thêm lượt LLM chỉ để ghi hoặc tóm tắt metric.

### Bước 2 — So chọn model trước, chưa đổi callback

Chuẩn bị sáu case đã có đặc tả và bằng chứng tham chiếu: UI nhỏ, regression test biết nguyên nhân, endpoint theo hợp đồng có sẵn, query/filter, thiết kế khó và câu hỏi chưa rõ. Chia trước ba case hiệu chỉnh và ba case kiểm tra độc lập; trong nhóm độc lập có regression test là ứng viên model tiết kiệm.

Chạy M0/M1/M2 trên cùng base/brief. Tối đa **36 lượt brainstorm/planning** và **12 lời gọi Jev** cho toàn bộ sáu case, chưa gồm đánh giá chất lượng/công sửa lại phải ghi riêng. Case bị chặn dừng đúng chỗ; không chạy ba lần Opus giống nhau chỉ để tăng mẫu đối chứng. Chốt trần ngân sách tổng hữu hạn trước khi chạy thật theo giá/gói thực tế.

### Bước 3 — Kiểm giảm callback sau khi có job độc lập

Chuẩn bị ít nhất **24 event fixture**: tám kết quả planning, tám phase/review/gate và tám task result. Kiểm controller/state/side effect bằng filesystem, git và process thật trong fixture cô lập; fake ranh giới dịch vụ/model. Sau đó Jev chạy shadow trên payload để đo usage, chưa thực thi quyết định.

So O0/O1/O2 với model cố định. Đếm những lượt coordinator thực sự tránh được, không lấy số event Jev trả lời làm số lần leader tiết kiệm. Lượt đầu leader và lượt xác nhận kế hoạch vẫn tồn tại.

### Bước 4 — Canary một mini-sprint

Dùng ít nhất **hai task đã có kế hoạch**, trong đó một task có **hai phase**, để đi đủ đường: leader → agent planning → leader duyệt → task → phase → task → leader. Ban đầu chạy một lane task mỗi lần. Task session dùng plan cũ, không brainstorm/planning lại. Giữ review và cổng hiện hành, đo cả công sửa kế hoạch/code.

### Bước 5 — Kết luận bằng bảng số, không bằng cảm giác

Báo cáo theo arm: token/model/stage, cache, lượt leader/task, token Jev, model nâng cấp, retry, task đạt, công làm lại và tổng chi phí. Tính:

```text
Tiết kiệm ròng = chi phí baseline tương đương
              − (leader + task + brainstorm + planning
                 + worker + review + Jev + retry + làm lại)
```

Mỗi attempt/request chỉ được tính một lần; retry/làm lại là các lượt bổ sung riêng, không cộng thêm lần nữa nếu subtotal theo stage đã bao gồm chúng.

Mục tiêu pilot đề xuất: **giảm ít nhất 20% token điều phối ở các nhóm callback được hỗ trợ**, hoặc **giảm ít nhất 20% token Opus/Sonnet brainstorm/planning ở nhóm task đủ điều kiện tiết kiệm**, đồng thời giữ chất lượng. Mục tiêu chi phí tổng tham khảo là **10%**, chưa phải dự báo. Jev còn phải chứng minh lợi ích tăng thêm so với luật thuần; nếu không thắng thì giữ luật cho nhóm đó.

Không đạt kiểm nội dung/bất biến, tăng công làm lại khiến tổng chi phí xấu hơn, hoặc phát sinh lỗi điều khiển thì tắt scope tương ứng và quay về wfcoc sau khi đối soát job. Kết quả cần công bố cả mẫu ít/nhiều, trường chưa biết giá và phần lợi ích đến từ controller, không gộp tất cả thành “Jev tiết kiệm”.

## 10. Có nên để Jev chọn model code?

**Jev là bên đánh giá task và chọn model phù hợp; router kiểm điều kiện thực thi.** Luồng khuyến nghị:

```text
Brief/kế hoạch task và bằng chứng code
    → Jev đánh giá tính chất, độ mới, phạm vi, nhu cầu suy luận và độ rõ
    → Jev chọn model code chính trong pool được phép
    → router kiểm → phase kế thừa model → test/review → receipt phản hồi
    → đánh giá lại chỉ khi phạm vi/năng lực cần thiết thay đổi
```

Jev nhận thông tin task, mẫu có sẵn/thiết kế mới, phụ thuộc, nhu cầu suy luận/debug, độ rõ tiêu chí, bằng chứng code và ngân sách. Nó có thể chọn model mạnh hơn sớm để giảm làm lại; không phải luôn chọn rẻ nhất. Kết quả gồm tín hiệu đánh giá có kiểu và profile model; phần mô tả lý do do controller tổng hợp từ các lựa chọn/bằng chứng, không giả định Jev sinh văn xuôi tùy ý. Quota, credential và điều kiện mở xingchi dự phòng do code kiểm.

Lưu đánh giá và model code mặc định ở cấp task. Phase/lượt sửa thường kế thừa; không gọi lại Jev chỉ vì bắt đầu phase mới. Đánh giá lại khi một phase khác hẳn phạm vi dự kiến hoặc có bằng chứng model thiếu năng lực. Fallback quota/nâng model bắt buộc theo bộ đếm do policy xử lý. Vòng auto-fix nội bộ hiện ghim model; chỉ mở validation/escalation mới khi có hook và test. Đổi backend giữ worktree/nhánh/diff và chỉ resume session tương thích.

Pilot **C0/C1/C2**: cùng plan/test/review, so router cũ, luật trên pool mới và Jev đánh giá task/chọn model trên cùng pool. Bắt đầu ba case code một phase, tối đa chín lượt writer ban đầu và ba lượt đánh giá task Jev. Sửa/review/đánh giá lại ghi riêng. Mini-sprint nhiều phase kiểm việc kế thừa không tốn thêm lời gọi Jev. So tổng chi phí/task đạt chuẩn, token theo nguồn, lần pass đầu và vòng sửa; công bố cả trường hợp luật thuần tốt hơn.

Xingchi chỉ được mở bằng bằng chứng hết hạn mức của các route code thường hợp lệ; 429 tạm thời, lỗi mạng, test đỏ hoặc tình trạng chưa rõ không đủ điều kiện. Các sàn model bắt buộc hiện hành vẫn giữ; không dùng reserve để hạ một lượt sửa bắt buộc Opus. Đường này kiểm bằng fixture, không cố tiêu hết token thật để thử.

## 11. Chốt phần context phase và lúc nào cần gọi task

Hợp đồng kỹ thuật đầy đủ: [jev-context-and-plan-repair.md](../docs/plan/workflow/jev-context-and-plan-repair.md).

### Những gì đã kiểm tra

- Planner hiện đã phải tạo prompt tự đủ ý **≤9 KB** cho từng phase, chứa file/ký hiệu thật, bước làm, test và tiêu chí xong (`ref/6.1-6.2-plan.md:22–28` trong skill workflow-stable).
- `phase.sh:46–48,87–108` đọc prompt đó để mở writer, nên controller có thể dùng prompt đã duyệt cộng dữ kiện thực tế thay vì gọi task viết prompt mới mỗi lần.
- Task coordinator hiện bị rotate mỗi phase; OpenCode backend còn xóa native session đã kết thúc. CLI cài trên máy là **OpenCode 1.19.6**, `run --help` có `--session`. Cần tích hợp giữ/resume ID riêng của task; chưa có bằng chứng luồng resume mới đã chạy.
- S15-06 có kế hoạch a–e nhưng sau cổng task đỏ đã thêm phase f. Đây là ví dụ cần diễn giải lỗi và viết chỉ dẫn mới, không thể chỉ ghép log vào prompt kế tiếp rồi coi như đủ.

### Ranh giới tự động / đánh thức task

| Trường hợp | Cách xử lý |
|---|---|
| Prompt đã duyệt, input từ phase trước hợp lệ, đủ điều kiện nhánh/review/gate | Jev quyết định chạy tiếp; controller dựng context mới; task vẫn đỗ |
| Chỉ thay SHA/PR/path theo binding đã cho phép, hoặc khôi phục được artifact đúng hash | Controller cập nhật dữ kiện, không gọi task |
| Chờ phụ thuộc/lock/quota hoặc lỗi hạ tầng tạm thời | Chờ/retry có điều kiện, không gọi task chỉ để báo trạng thái |
| Lỗi đã xác minh nằm trong phase và có hợp đồng sửa đủ ý | Jev chuyển sửa trong ngân sách, không lập lại plan |
| Thiếu prompt không khôi phục được, API/logic thực tế mâu thuẫn kế hoạch, chưa rõ nguyên nhân/ownership, findings còn tranh luận | Gọi task với câu hỏi và bằng chứng cụ thể |
| Cần thêm phase, đổi hướng, chia lại phạm vi hoặc thêm file ngoài hợp đồng | Task/planner viết bản vá đúng phần plan/prompt bị ảnh hưởng |
| Vấn đề thuộc task khác hoặc cần quyết định nghiệp vụ mới | Jev chuyển đúng cấp leader/chủ dự án; không đoán |

**Controller chỉ ghép dữ kiện đã xác minh; không tự nghĩ ra hướng xử lý mới.** Context phase gồm prompt đã duyệt + trạng thái/đầu ra cần dùng + base/SHA + lệnh/tiêu chí/skill bắt buộc. Không dán toàn bộ hội thoại và log. Nếu không vừa giới hạn thì đề nghị tách/sửa prompt, không cắt yêu cầu.

### Đánh thức task rồi quay lại tự động thế nào?

1. Ghi một case theo nguyên nhân/revision; giữ các phase bị ảnh hưởng, không mở trùng lượt task.
2. Resume đúng native session ID của task với gói delta: đã xong gì, hiện đang ở đâu, dữ kiện nào thiếu/mâu thuẫn và cần quyết định gì.
3. Task chẩn đoán hoặc giao planner sửa **đúng phần bị ảnh hưởng**, không brainstorm/planning lại toàn bộ mặc định.
4. Kiểm bản vá, prompt đầy đủ, phạm vi/test/policy và revision; xuất bản đồng bộ phase graph, plan và prompt mới. Không sửa lịch sử phase đã merge hoặc reset vòng sửa.
5. Task đỗ lại; Jev chọn hành động tiếp theo từ state mới; controller mở worker mới với context tự đủ.

Một lượt đánh thức logic có thể tốn nhiều model/tool call để giải quyết vấn đề; phải tính tất cả. Cập nhật file trạng thái khi task ngủ thì không gọi model. Nếu native session mất/hết budget, chỉ khôi phục context gọn khi có nhu cầu thật, không restart theo số phase. Process CLI có thể chạy lại lúc resume nhưng vẫn dùng cùng native session ID.

**Kết quả cần đạt khi thử:** đường bình thường nhiều phase có **0 lần gọi lại/restart task coordinator sau bootstrap**; ca lệch kế hoạch có một case được xử lý có mục tiêu, patch đúng phần cần đổi rồi tiếp tục. Vẫn giữ worker riêng cho từng phase, Jev điều phối và model task đã đánh giá. Bổ sung metric bytes context, lần tạo/resume phiên, lý do wake và số patch plan vào báo cáo token toàn luồng.

Phiên nghiên cứu này chỉ đọc code/artifact và chạy `opencode --version`, `opencode run --help`; chưa gọi Jev, resume model thật hoặc chạy pipeline mới.
