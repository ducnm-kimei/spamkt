# workflow-stable: luồng tự động duy nhất của spamkt

Trạng thái: chủ dự án chốt 26/11/2026 · lấy từ `workflow-stable` của workshopman-crm (nhánh `chore/workflow-stable-pipeline`, 25/11/2026), chỉnh cho spamkt. Từ ngày này `cook`, `cook2` (Codex), `cook3`, `cook4` và `cook2-xc` đã bỏ; chỉ còn `/workflow-stable`. Thứ tự ưu tiên khi mâu thuẫn như `CLAUDE.md`: bất biến > skill dự án > ADR > tài liệu này. Quy trình từng bước ở `.claude/skills/workflow-stable/SKILL.md` (+ `ref/`), rủi ro và merge ở `agent-workflow.md`, chuẩn xong ở `definition-of-done.md`.

## 1. Nguyên tắc

1. **Một sprint, một leader, nhiều lane.** Leader chỉ điều phối. Mỗi task chạy trong một lane (worktree `../spamkt-cook2-<task>`, stack Docker, Remote Control `cook2-<task>`). Tối đa **3 lane task** (`COOK2_MAX_PARALLEL`) cộng 1 leader.
2. **Leader đỗ, không lặp.** Mỗi lần được đánh thức: `leader-tick.sh <S> --show` → xử lý từng sự kiện → `--ack` → dòng cuối `COOK_RESULT: stopped`. Runner chạy `leader-tick` mỗi ~3 phút khi leader đỗ; leader idle `COOK2_LEADER_IDLE_POLLS` (3) lần poll liên tiếp mà chưa in `COOK_RESULT` cũng được coi là đã đỗ.
   **Một phiên leader cho cả sprint** (chủ dự án chốt 10/12/2026): khi có sự kiện, runner **tiếp tục đúng phiên leader đang đỗ** (`claude --bg --resume`, lời nhắc ngắn, không gọi lại `/workflow-stable`) thay vì mở phiên mới nạp lại CLAUDE.md và SKILL.md (khoảng 40k token ghi cache giá ×2). Chỉ mở phiên mới khi resume đắt hơn: phiên đã nghỉ ≥ `COOK2_LEADER_RESUME_MIN` (55) phút (cache 1 giờ đã nguội) hoặc context ≥ `COOK2_LEADER_MAX_CTX` (150k); quyết định ở `scripts/workflow-stable/resume-check.py`. `COOK2_LEADER_RESUME=off` quay về cách cũ. Lane **vẫn** mỗi phase một phiên: đo trên S10/S11, mang lịch sử các phase trước đắt hơn mở phiên mới (mô phỏng: +7–14% chi phí lane).
   **Runner tự mở lại luồng của task đỏ** (11/12/2026, `auto_respawn_red`): khi mọi sự kiện chưa xác nhận đều là `RED <task>` (lane đã chết; lane còn sống không bắn RED) và còn chỗ trống, runner chạy `cook2-lanes.sh spawn <task> <sprint> <mode>` thay vì đánh thức leader (ba trong sáu lần đánh thức có ích của S15 chỉ kết thúc bằng đúng lệnh này). Tối đa `COOK2_RED_RESPAWN_MAX` (2) lần mỗi task trong 6 giờ; sự kiện khác, hết chỗ, spawn lỗi hoặc quá hạn mức thì đánh thức leader như cũ. `COOK2_RED_AUTO_RESPAWN=off` tắt.
   **Runner leader khởi động lại** (port từ workshopman-crm #3509, 10/12/2026): runner lưu id phiên leader vào `.cook2/<sprint>/runner/leader-session` và băm `SKILL.md` + `CLAUDE.md` lúc phiên nạp luật vào `leader-rules` (chỉ leader ghi, lane không bao giờ ghi). Lúc khởi động, `start_leader` resume phiên đã lưu bằng lời nhắc ngắn **chỉ khi** `resume-check.py` cho phép, không còn phiên sống ở worktree và băm luật không đổi; ngược lại mở phiên mới. Resume lỗi thì mở đúng một phiên mới (không lặp). `COOK2_LEADER_RESUME=off` luôn mở phiên mới.
   **Leader hết lượt không có `COOK_RESULT` là đỗ, không phải kết thúc bất thường** (11/12/2026): phiên `claude --bg` hết lượt có trạng thái `done` mà vẫn nhận chat; leader trả lời chat của chủ dự án rồi hết lượt (hoặc viết dấu ở dạng runner không đọc được) thì runner đỗ và leader-tick resume đúng phiên đó, không mở phiên mới và không tính vào `MAX_FAILS`. `stopped`/`failed` (phiên chết thật), lane và phiên OpenCode giữ cách cũ. Mỗi lần đánh thức bằng `claude --bg --resume` luôn **sinh id phiên mới** (đã thử 11/12/2026: `ad4bd273` → `b19dccee`) nên danh sách phiên có thêm một dòng leader mỗi lần đánh thức; đó là cuộc hội thoại cũ nối tiếp (cache đọc ~100k token, khoảng 10–15k eq), không phải leader mới nạp lại luật (khoảng 100k eq). Sau khi tiếp tục thành công, runner chạy `claude rm <id cũ>` để danh sách chỉ còn một dòng leader (đã thử 11/12/2026: gỡ dòng khỏi danh sách, giữ hội thoại, không đụng worktree không do phiên tạo).
   **`RED <task>` chỉ bắn khi runner của lane task đó không còn sống** (11/12/2026): lane còn sống tự sửa cổng task đỏ của nó (tự mở PR sửa), lane treo thì có `LANE TREO`; đánh thức leader chỉ để đọc "lane tự xử lý" tốn một lượt đọc cả ngữ cảnh (S15 09:28). `COOK_RESULT` chấp nhận ghi chú sau gạch ngang hoặc trong ngoặc (`COOK_RESULT: stopped (luồng đang chạy: …)`).
   **Mở luồng phụ không bị `reap` đóng nhầm:** `cook2-lanes.sh spawn` ghi dấu `.cook2/lanes/<task>.spawning` trước khi claim (xóa nếu claim lỗi hoặc spawn xong); `reap` bỏ qua luồng có dấu trẻ hơn `COOK2_SPAWN_MARK_MIN` (10) phút, spawn bỏ cuộc thì dấu tự hết hạn. Giới hạn: `spawn` chạy `make workflow-stable-bg` đồng bộ, nếu bước dựng kéo dài hơn `COOK2_SPAWN_MARK_MIN` thì dấu hết hạn trước khi runner giữ khóa; tăng biến này nếu máy dựng chậm. `cook2-lane-close.sh` quét mọi phiên còn sống ở worktree của luồng trên mọi thư mục tài khoản (`~/.claude`, `~/.claude-acc*`) và dừng từng phiên bằng đúng `CLAUDE_CONFIG_DIR` của tài khoản đó, kể cả khi đã có id phiên, nên lần mở lại không dùng lại phiên cũ.
3. **Claude làm mọi vai**, ba ngữ cảnh tách nhau: điều phối, người viết code (`claude -p` riêng, `phase.sh`), reviewer (agent mới, không thấy hội thoại người viết). Model theo `scripts/workflow-stable/models.json`.
4. **Ba tầng test** (chủ dự án chốt 10/12/2026): phase/PR chỉ review rồi merge (trước đó `verify.sh` chế độ nhẹ: gen + fmt + lint, migrate khi chạm migration; không `make up`, không build image app, không test); task: `task-gate.sh` nhẹ (gen-check, lint, migrate + catalog gate, Vitest của task, web-check) rồi đóng task; sprint: `sprint-gate.sh` là nơi duy nhất build image và chạy `make test` đầy đủ + `make smoke-zalo` + `make e2e-zalo` + `make e2e-khach`.
5. **Mọi merge qua cổng script** (`finish.sh`, `merge-pr.sh`, đều chạy `cook-merge-check.sh` lấy từ `origin/dev`). Mọi PR vào `dev`; chỉ chủ dự án merge `dev` → `main`.
6. **Merge mặc định `auto` cho toàn dự án** (kể cả `needs-owner` và vùng `owner_only`, qua `--auto R3` + security review; xem `docs/plan/workflow/commands.md` "Luật merge vào `dev`").

## 2. Gối đầu sprint

Cổng sprint mất hàng chục phút; trong lúc đó sprint kế được chuẩn bị (chỉ brainstorm và kế hoạch):

1. Khi mọi task của sprint N đã `done`, `leader-tick` phát `GATE`; nếu bảng task `docs/plan/tasks/S<N+1>.md` đã có trên `origin/dev`, sprint N+1 chưa xong, chưa có leader/worktree và không sprint nào khác đang chuẩn bị thì phát thêm `PREP S<N+1>`.
2. Leader N chạy `scripts/cook2-lanes.sh prep S<N+1> <auto|owner>` (kế thừa chế độ merge) **trước** khi chạy cổng. Lệnh đặt dấu `.cook2/prep/S<N+1>` và mở leader N+1 ở **chế độ chuẩn bị**.
3. Leader N+1 nhận `PLAN` (không phải `SLOT`) và `spawn` các lane chỉ làm Bước 0–2 (đọc task, brainstorm + G1, kế hoạch + G2, `prompt-<phase>.md`); mọi câu hỏi dùng đề xuất mặc định ghi "mặc định, chưa xác nhận bởi chủ dự án". Không code, nhánh, PR, Docker, merge. Xong: `state.json` `step=planned` và `cook2-lanes.sh planned <task>`.
4. **Chặn bằng script:** `cook-merge-check.sh` (dùng chung hai đường merge) từ chối PR có mã sprint đó trong tên nhánh/tiêu đề; `finish.sh` chặn thêm theo tên task (thoát mã 3). Không đọc được PR thì từ chối.
5. Khi sprint N xong (cổng xanh, mọi dòng `done`), `leader-tick` của N+1 gỡ dấu và phát `OPEN` một lần; leader N+1 làm như bình thường, task `planned` được `spawn` lại và khôi phục kế hoạch. Gỡ tay: `cook2-lanes.sh unprep S<N+1>`.
6. Chỉ chuẩn bị trước **một** sprint. Dấu mồ côi chặn sprint khác: kiểm `ls .cook2/prep`.

Cổng sprint của luồng tự động chạy chế độ `parallel` như workshopman-crm (`scripts/workflow-stable/sprint-gate-run.sh <sprint> parallel <sprint>`, `agent-workflow.md` mục tầng sprint): tạm dừng các runner khác của repo trong lúc cổng chạy rồi tự resume; leader sprint kế và các lane chuẩn bị (dấu `.cook2/prep/<sprint>`) **không** bị dừng.

## 3. Sửa lỗi leader (W1–W6 của workshopman-crm)

| # | Lỗi | Cách sửa ở spamkt |
| --- | --- | --- |
| W1 | Prompt leader bảo lặp rồi `wait`, ngược với skill | `FILL_HINT` ở runner: một lượt rồi đỗ, không `wait` |
| W2 | Leader idle không in `COOK_RESULT` thì không bao giờ được đánh thức | Runner đếm poll idle, coi là đã đỗ sau `COOK2_LEADER_IDLE_POLLS` |
| W3 | Skill tự mâu thuẫn "mỗi vòng lặp" vs "đỗ" | Skill viết lại theo "mỗi lần được đánh thức" |
| W4 | `spawn` từ chối `3/3` khi `slots` báo còn chỗ | `spawn` in danh sách runner giữ slot (`COOK2_SLOTS_LIST=1`) |
| W5 | Log `reap` lặp cho lane chết còn worktree chưa commit | `reap` ghi `.cook2/lanes/<task>.reap-kept`, `spawn` xóa dấu |
| W6 | `.cook2-launch-*.log` hiện `??` | Thêm vào `.gitignore` |

## 4. Biến thể: OpenCode viết code

`make workflow-stable-oc T=S6` giữ nguyên mọi thứ ở trên, chỉ thay người viết code của từng phase bằng OpenCode (model theo vai (chủ dự án chốt 09/12/2026, `models.json` mục `opencode`, provider `opencode-go` = đăng nhập OpenCode Go của chủ dự án): việc bậc sonnet → `deepseek-v4.1-flash`, việc bậc opus → `glm-5.3`; phase độ phức tạp cao, R3 hoặc từ vòng sửa thứ 2 lên GLM 5.3; chạy trong bubblewrap); Claude vẫn brainstorm, lập kế hoạch, kiểm chứng và review. Chi tiết ở mục "Luồng OpenCode" của skill. Cấu hình: `scripts/workflow-stable/opencode.sh` (`--check`), `.cook2/<target>/implementer`, `.cook2/<target>/oc-model` (chỉ khi chủ dự án ghim một model: `OC_MODEL=… OC_PROVIDER=…`), `COOK2_OC_MODEL`, `COOK2_OC_ENV` (mặc định `~/.codex-acc2/env`).

## 5. Biến thể: full OpenCode (và dự phòng khi Claude hết token)

`make workflow-stable-ocfull T=S6` chạy cả luồng bằng OpenCode (model theo vai (chủ dự án chốt 09/12/2026, `models.json` mục `opencode`, provider `opencode-go` = đăng nhập OpenCode Go của chủ dự án): việc bậc sonnet → `deepseek-v4.1-flash`, việc bậc opus → `glm-5.3`: điều phối bằng DeepSeek Flash (task đã viết sẵn), brainstorm và lập kế hoạch do agent `ws-planner` (GLM 5.3); reviewer `ws-reviewer-fast` (DeepSeek Flash) cho review R0–R2, đánh giá rủi ro, kiểm spec; `ws-reviewer` (GLM 5.3) cho review R3 và tenant/zalo/security reviewer. Reviewer cùng họ model với người viết code nên độc lập kém hơn Claude). Đây cũng là chỗ runner tự chuyển sang khi Claude chạm usage limit (thay vì ngủ tới giờ reset), rồi tự quay lại Claude sau mốc reset; chỉ khi chủ dự án bật công tắc `make workflow-stable-fallback V=on` (mặc định tắt). **Rủi ro chủ dự án chấp nhận khi bật:** phiên điều phối OpenCode không sandbox, có token gh/docker, danh sách chặn lách được (biến `COOK2_FULL_OC`, `git -C . push`, `curl` API GitHub, ghi script rồi chạy), và dev không có branch protection ở phía GitHub. Giảm nhẹ: cùng cổng merge như mọi luồng (R2/R3 cần nhận xét security-review và `--reviewed <sha>`), `opencode run --pure`, denies trong `opencode-orchestrator.json`, review bằng `ws-reviewer`, PR gắn `owner-spot-check`. Khác biệt và giới hạn (không Remote Control, không `guard.py`, quyền thay bằng cấu hình OpenCode) ở mục "Luồng full OpenCode" của skill.

Mỗi phiên OpenCode chỉ được 100 lượt gọi model (chủ dự án 04/12/2026). Từ khoảng 80 lượt, phiên tóm tắt vào `.cook2/<T>/handoff-notes.md` rồi bàn giao. Runner mở phiên mới tại chỗ, phiên đó đọc bản tóm tắt trước. Một phiên tắt vì hết lượt mà chưa bàn giao cũng được nối tiếp như vậy, không đóng luồng phụ (chi tiết: skill `workflow-stable`, mục full OpenCode).

Phiên OpenCode xong việc thì bị xóa khỏi kho phiên của OpenCode (chủ dự án 05/12/2026): runner chạy `oc_sweep` khi mở phiên mới, khi đóng luồng phụ và khi thoát; phiên đang chạy và phiên viết code của phase hiện tại được giữ.

## 6. Cách chạy

```bash
make workflow-stable T=S6                 # leader sprint (phiên nền, Remote Control cook2-S6)
make workflow-stable-bg T=S6              # như trên, tách khỏi terminal
make workflow-stable-oc T=S6              # OpenCode (DeepSeek Flash / GLM 5.3 theo vai) viết code, Claude điều phối + review
make workflow-stable-ocfull T=S6          # OpenCode làm mọi vai (cũng là dự phòng khi Claude hết limit)
make workflow-stable T=S6-11              # đúng một task
make workflow-stable T=S6 MERGE=owner     # chủ dự án merge mọi PR
make cook2-status T=S6 | cook2-stop T=S6 | cook2-lanes | cook2-board T=S6 [HEAL=1]
make cook2-account | cook2-pause | cook2-switch A=acc2
scripts/workflow-stable/leader-tick.sh S6 --show
scripts/workflow-stable/restart-runner.sh S6 --when-idle   # sau khi sửa script
```

Chỉ chạy **một** runner mỗi sprint. Tên `cook2-*` của runner/lanes/worktree và thư mục `.cook2/` giữ nguyên để không mất trạng thái các sprint đang chạy.
