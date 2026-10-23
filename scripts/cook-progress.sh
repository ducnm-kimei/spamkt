#!/usr/bin/env bash
# Progress reporting for /cook (agent-workflow.md §8a): one GitHub issue per sprint shows where
# the loop is, every PR gets a full report as a comment there, and each event is pushed to ntfy.
#
#   scripts/cook-progress.sh event  S0 "S0-01b: agent đang code (nhánh s0/S0-01b-with-tenant)"
#   scripts/cook-progress.sh pr     S0 12 opened|ready|needs-owner|mergeable|fixing|merged|blocked
#   scripts/cook-progress.sh status S0          # print the status (used by make cook-status)
#
# Events are appended to .cook/progress-<sprint>.log (not committed); the issue body is rebuilt
# from it plus .cook/state.json and the sprint's PR list. GitHub failures never stop /cook.
set -uo pipefail
cmd=${1:?usage: cook-progress.sh event|pr|status <sprint> ...}
SPRINT=${2:?sprint required}
cd "$(git rev-parse --show-toplevel)" || exit 0
mkdir -p .cook
LOG=".cook/progress-$SPRINT.log"
TITLE="cook $SPRINT: tiến độ"
now() { date '+%Y-%m-%d %H:%M'; }

CACHE=".cook/progress-issue-$SPRINT"
issue_number() {
  local n list
  n=$(cat "$CACHE" 2>/dev/null)
  if [ -n "$n" ] && [ "$(gh issue view "$n" --json state --jq .state 2>/dev/null)" = "OPEN" ]; then printf '%s' "$n"; return; fi
  # List (not search: the search index lags and would create duplicates). Create only if the list call worked.
  list=$(gh issue list --label cook-status --state open --limit 100 --json number,title 2>/dev/null) || return 0
  n=$(printf '%s' "$list" | python3 -c 'import json,sys; t=sys.argv[1]; print(next((str(i["number"]) for i in json.load(sys.stdin) if i["title"]==t), ""))' "$TITLE")
  if [ -z "$n" ]; then
    n=$(gh issue create --title "$TITLE" --label cook-status --body "Đang khởi tạo…" 2>/dev/null | grep -oE '[0-9]+$')
  fi
  [ -n "$n" ] && printf '%s' "$n" > "$CACHE"
  printf '%s' "$n"
}

render_body() {
  python3 - "$SPRINT" "$LOG" <<'PY'
import json, subprocess, sys, os
sprint, log = sys.argv[1], sys.argv[2]
sys.path.insert(0, "scripts")
from cook_report import open_asks
import re
# Human labels for .cook/state.json steps.
STEP = {"planning": "đang lập kế hoạch", "planned": "đã lập kế hoạch", "agent_running": "agent đang code/sửa",
        "pr_open": "chờ CI", "ci_green": "đang review", "reviewed": "review xong, đang resolve nhận xét",
        "merged": "đã merge", "needs_owner": "chờ bạn duyệt", "blocked": "bị chặn"}
# The last PR event logged by `cook-progress.sh pr` decides "waiting for you", not the needs-owner label:
# that label is set when the PR opens (it only says who merges), long before review is done.
last_event = {}
if os.path.exists(log):
    for line in open(log, encoding="utf-8"):
        m = re.search(r"(?:\[pr\]|^\S+ \S+ PR) #(\d+) ([a-z-]+)\s*$", line)   # new marker, or the old format
        if m:
            last_event[int(m.group(1))] = m.group(2)
def esc(t):  # untrusted agent-written text: keep it from breaking the table or pinging people
    return t.replace("|", "\\|").replace("@", "@\u200b")
out = [f"Trang này do `/cook` tự cập nhật sau mỗi bước. Mỗi PR có báo cáo đầy đủ ở phần bình luận bên dưới.", ""]
s = {}
try:
    s = json.load(open(".cook/state.json"))
    out += ["## Đang làm", "",
            f"- Task: **{s.get('task','?')}{s.get('pr_suffix') or ''}** · bước: {STEP.get(s.get('step'), s.get('step','?'))}"
            + (f" · PR #{s['pr']}" if s.get("pr") else "")
            + (f" · nhánh `{s['branch']}`" if s.get("branch") else "")
            + (f" · base `{s['base']}`" if s.get("base") else ""),
            f"- Vòng sửa: {s.get('fix_rounds', 0)} · cập nhật: {s.get('updated_at','?')}", ""]
except Exception:
    out += ["## Đang làm", "", "- (chưa có `.cook/state.json`)", ""]
try:
    prs = json.loads(subprocess.run(["gh", "pr", "list", "--label", f"sprint:{sprint}", "--state", "all", "--limit", "100",
        "--json", "number,title,state,labels,additions,deletions,url,baseRefName,headRefName"], capture_output=True, text=True).stdout or "[]")
except Exception:
    prs = []
by_head = {}
for p in sorted(prs, key=lambda p: ({"OPEN": 2, "MERGED": 1}.get(p["state"], 0), p["number"])):
    by_head[p["headRefName"]] = p      # open PR wins over a merged/closed one reusing the branch name
def parent_merged(p):
    par = by_head.get(p["baseRefName"])
    return bool(par) and par["state"] == "MERGED"
def ready_now(p):
    """Only claim "mergeable now" once cook said so: a stacked child's base flips to dev on GitHub
    before cook has synced it and CI has re-run; until the `mergeable` event it is still syncing."""
    ev = last_event.get(p["number"])
    stacked = any(l["name"] == "stacked" for l in p["labels"])
    return p["baseRefName"] == "dev" and (ev == "mergeable" or (ev == "needs-owner" and not stacked))
def parent_txt(p):
    par = by_head.get(p["baseRefName"])
    return f"#{par['number']}" if par else f"`{esc(p['baseRefName'])}`"
waiting = [p for p in prs if p["state"] == "OPEN" and last_event.get(p["number"]) in ("needs-owner", "mergeable")]
def body_of(n):
    return json.loads(subprocess.run(["gh", "pr", "view", str(n), "--json", "body"], capture_output=True, text=True).stdout or "{}").get("body", "")
if waiting:
    out += ["## Việc bạn cần làm", ""]
    for p in sorted(waiting, key=lambda p: p["number"]):
        k = len(open_asks(body_of(p["number"])))
        if ready_now(p):
            out.append(f"- 🟢 **#{p['number']}** merge được ngay → "
                       + (f"trả lời {k} câu trong app Claude, rồi gõ `merge #{p['number']}`" if k else f"gõ `merge #{p['number']}` trong app Claude"))
        elif p["baseRefName"] == "dev" or parent_merged(p):
            out.append(f"- 🔄 #{p['number']} PR cha đã merge, cook đang đồng bộ và chờ CI (sẽ báo khi merge được)")
        else:
            out.append(f"- ⌛ #{p['number']} chờ PR cha {parent_txt(p)} merge trước (đọc trước được)")
    out.append("")
if prs:
    out += ["## PR của sprint", "", "| PR | Tiêu đề | Trạng thái | Rủi ro | Dòng |", "| --- | --- | --- | --- | --- |"]
    for p in sorted(prs, key=lambda p: p["number"]):
        labels = [l["name"] for l in p["labels"]]
        risk = next((l for l in labels if l.startswith("risk:")), "")
        ev = last_event.get(p["number"])
        if p["state"] == "MERGED":
            state = "✅ đã merge"
        elif p["state"] == "CLOSED":
            state = "đã đóng"
        elif ev in ("needs-owner", "mergeable"):
            state = ("🟢 **merge được ngay** (đã báo)" if ready_now(p)
                     else "🔄 đang đồng bộ sau khi PR cha merge" if p["baseRefName"] == "dev" or parent_merged(p)
                     else f"⌛ chờ PR cha {parent_txt(p)} (đã báo)")
        elif ev == "blocked":
            state = "⛔ bị chặn (đã báo)"
        elif s.get("pr") == p["number"]:
            fix = f", vòng sửa {s['fix_rounds']}" if s.get("fix_rounds") and s.get("step") == "agent_running" else ""
            state = f"🔧 đang xử lý: {STEP.get(s.get('step'), s.get('step', '?'))}{fix}"
        else:
            state = "🔧 đang xử lý"
        out.append(f"| #{p['number']} | {esc(p['title'])} | {state} | {risk} | +{p['additions']}/−{p['deletions']} |")
    out.append("")
if os.path.exists(log):
    lines = open(log, encoding="utf-8").read().splitlines()[-25:]
    out += ["## Nhật ký gần nhất", ""] + [f"- {esc(l)}" for l in reversed(lines)]
print("\n".join(out))
PY
}

update_issue() {
  local n body
  n=$(issue_number); [ -n "$n" ] || return 0
  body=$(render_body)
  gh issue edit "$n" --body "$body" >/dev/null 2>&1 || true
  printf '%s' "$n"
}

case "$cmd" in
  event)
    msg=${3:?message required}
    printf '%s %s\n' "$(now)" "$msg" >> "$LOG"
    update_issue >/dev/null
    ;;
  pr)
    pr=${3:?PR number required}; ev=${4:?event required}
    # Authoritative level = fresh re-grade with dev's classifier (a PR can tamper with its own CI label).
    COOK_LEVEL=$(scripts/cook-merge-check.sh "$pr" --owner 2>/dev/null | head -1 | grep -oE '\bR[0-3]\b' | head -1)
    export COOK_LEVEL
    report=$(python3 - "$pr" "$ev" <<'PY'
import json, re, subprocess, sys
pr, ev = sys.argv[1], sys.argv[2]
d = json.loads(subprocess.run(["gh", "pr", "view", pr, "--json",
    "number,title,url,body,additions,deletions,changedFiles,files,labels,baseRefName,headRefName"],
    capture_output=True, text=True).stdout)
labels = [l["name"] for l in d["labels"]]
import os
risk = (f"risk:{os.environ['COOK_LEVEL']}" if os.environ.get("COOK_LEVEL")
        else next((l for l in labels if l.startswith("risk:")), "risk:?"))
head = {"opened": "🆕 PR mới", "ready": "✅ PR sẵn sàng (test trên máy xanh, review sạch)", "needs-owner": "⏳ Cần bạn review",
        "merged": "🔀 Đã merge", "blocked": "⛔ Bị chặn",
        "mergeable": "🟢 Giờ duyệt được (PR cha đã merge)", "fixing": "🔧 Đang sửa theo yêu cầu của bạn"}.get(ev, ev)
sections = {}
for part in re.split(r"(?m)^## ", d.get("body") or ""):
    if part.strip():
        name, _, text = part.partition("\n")
        text = re.sub(r"<!--.*?-->", "", text, flags=re.S).strip()
        if text:
            sections[name.strip()] = text
want = ["Tóm tắt", "Cách review", "Đã kiểm chứng", "Cần chủ dự án quyết", "Cần chủ dự án xác nhận",
        "Rủi ro và cách hoàn tác", "Việc phát sinh", "Quy trình"]
nomention = lambda t: t.replace("@", "@\u200b")   # agent-written text must not ping people
md = [f"### {head}: [#{d['number']} {nomention(d['title'])}]({d['url']})", "",
      f"`{d['headRefName']}` → `{d['baseRefName']}` · {risk} · {d['changedFiles']} file · +{d['additions']}/−{d['deletions']}"
      + (" · xếp chồng" if "stacked" in labels else ""), ""]
if ev in ("opened", "needs-owner", "ready", "mergeable"):
    for w in want:
        if w in sections:
            md += [f"**{w}**", "", nomention(sections[w]), ""]
    md += ["<details><summary>File thay đổi</summary>", ""]
    md += [f"- `{f['path']}` +{f['additions']}/−{f['deletions']}" for f in d["files"]]
    md += ["", "</details>"]
# ntfy is a public server: fixed format only (number, task id, event, risk, size), never titles or summaries.
task = (re.match(r"\s*(S\d+-\d+[a-z]?)", d["title"]) or [None, ""])[1]
sys.path.insert(0, "scripts")
from cook_report import open_asks
asks = open_asks(d.get("body"))
short = f"{head} #{d['number']} {task} · {risk} · {d['changedFiles']} file +{d['additions']}/−{d['deletions']}"
if ev in ("needs-owner", "mergeable"):
    if d["baseRefName"] != "dev":   # parent PR number only: branch names are free text
        par = json.loads(subprocess.run(["gh", "pr", "list", "--head", d["baseRefName"], "--state", "open", "--json", "number"],
                                        capture_output=True, text=True).stdout or "[]")
        short += f" · chờ PR cha #{par[0]['number']} merge trước" if par else " · chờ PR cha merge trước"
    short += (f" · {len(asks)} việc cần bạn quyết (trả lời trước khi merge)" if asks else "")
    short += f" → App Claude, phiên cook: merge #{d['number']} | sửa #{d['number']}: …"
print(json.dumps({"md": "\n".join(md), "short": short[:400], "url": d["url"]}))
PY
)
    if [ -z "$report" ]; then
      # GitHub hiccup: still log and notify (a needs-owner push must never be lost silently), then fail loudly.
      printf '%s [pr] #%s %s\n' "$(now)" "$pr" "$ev" >> "$LOG"
      COOK_NTFY_TITLE="cook $SPRINT" scripts/cook-notify.sh "PR #$pr: $ev (không đọc được chi tiết từ GitHub)"
      exit 1
    fi
    md=$(printf '%s' "$report" | python3 -c 'import json,sys;print(json.load(sys.stdin)["md"])')
    short=$(printf '%s' "$report" | python3 -c 'import json,sys;print(json.load(sys.stdin)["short"])')
    url=$(printf '%s' "$report" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
    printf '%s [pr] #%s %s\n' "$(now)" "$pr" "$ev" >> "$LOG"
    n=$(update_issue)
    [ -n "$n" ] && gh issue comment "$n" --body "$md" >/dev/null 2>&1 || true
    COOK_NTFY_TITLE="cook $SPRINT" COOK_NTFY_CLICK="$url" scripts/cook-notify.sh "$short"
    ;;
  status)
    echo "== .cook/state.json"; cat .cook/state.json 2>/dev/null || echo "(chưa có)"; echo
    echo "== Runner (20 dòng cuối)"; tail -n 20 .cook/runner/runner.log 2>/dev/null || echo "(chưa có)"; echo
    echo "== Nhật ký tiến độ (15 dòng cuối)"; tail -n 15 "$LOG" 2>/dev/null || echo "(chưa có)"; echo
    echo "== PR đang mở của $SPRINT"; gh pr list --label "sprint:$SPRINT" --state open 2>/dev/null; echo
    n=$(gh issue list --label cook-status --state open --json number,title,url --jq ".[] | select(.title == \"$TITLE\") | .url" 2>/dev/null | head -1)
    echo "== Trang tiến độ: ${n:-(chưa tạo)}"
    ;;
  *) echo "unknown command: $cmd" >&2; exit 2 ;;
esac
