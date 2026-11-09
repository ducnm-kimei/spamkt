#!/usr/bin/env bash
# Batch review for the owner before merging dev -> main (agent-workflow.md §6 "Luật P5").
#
#   scripts/release-digest.sh [<from-ref> [<to-ref>]]   # default origin/main origin/dev
#
# Prints Markdown: every PR squash-merged into dev in from..to, R3 first, with its labels and whether the
# PR carries a review (comment, PR review or inline review comments) and a "[security-review …]" comment. A review comment that is only a
# file path (".cook2/…/review-….md", 17 PRs before #610) counts as missing. Read-only: GitHub API reads only.
set -uo pipefail
FROM=${1:-origin/main} TO=${2:-origin/dev}
cd "$(git rev-parse --show-toplevel)" || exit 2
git fetch -q origin || { echo "release-digest: git fetch failed" >&2; exit 2; }
prs=$(git log --format=%s "$FROM..$TO" | sed -nE 's/.*\(#([0-9]+)\)$/\1/p' | sort -un)
[ -n "$prs" ] || { echo "Không có PR nào trong $FROM..$TO."; exit 0; }
gh pr list --state merged --base dev --limit 2000 --json number,title,labels,mergedAt > "${TMPDIR:-/tmp}/release-digest-prs.json" \
  || { echo "release-digest: gh pr list failed" >&2; exit 2; }
printf '%s\n' $prs | python3 -c '
import json, re, subprocess, sys
meta = {p["number"]: p for p in json.load(open(sys.argv[1]))}
rows = []
for n in (int(l) for l in sys.stdin if l.strip()):
    p = meta.get(n, {"title": "?", "labels": [], "mergedAt": ""})
    labels = [l["name"] for l in p["labels"]]
    risk = next((l.split(":")[1] for l in labels if l.startswith("risk:")), "-")
    review = security = "—"
    if risk in ("R2", "R3") or "needs-owner" in labels:
        out = subprocess.run(["gh", "pr", "view", str(n), "--json", "comments,reviews",
                              "--jq", "[.comments[].body] + [.reviews[].body]"], capture_output=True, text=True)
        bodies = json.loads(out.stdout or "[]")
        inline = subprocess.run(["gh", "api", "repos/{owner}/{repo}/pulls/%d/comments" % n, "--jq", "length"],
                                capture_output=True, text=True).stdout.strip()
        real = [b for b in bodies if len(b.strip()) >= 40 and not re.fullmatch(r"\s*\S+\.md\s*", b)]
        reviewed = any(re.search(r"(?i)review", b) for b in real) or (inline.isdigit() and int(inline) > 0)
        review = "có" if reviewed else "**THIẾU**"
        security = "có" if any("[security-review " in b for b in bodies) else "không"
    rows.append((risk, n, p["title"][:80], ",".join(l for l in labels if not l.startswith("risk:")), review, security, p["mergedAt"][:10]))
order = {"R3": 0, "R2": 1, "R1": 2, "R0": 3, "-": 4}
rows.sort(key=lambda r: (order.get(r[0], 5), r[1]))
print("# Duyệt theo lô %s..%s: %d PR\n" % (sys.argv[2], sys.argv[3], len(rows)))
print("Thiếu review: %d · R3: %d · R2: %d\n" % (sum(r[4] == "**THIẾU**" for r in rows), sum(r[0] == "R3" for r in rows), sum(r[0] == "R2" for r in rows)))
print("| Mức | PR | Tiêu đề | Nhãn | Review | Security review | Merge |")
print("| --- | --- | --- | --- | --- | --- | --- |")
for r in rows:
    print("| %s | #%d | %s | %s | %s | %s | %s |" % (r[0], r[1], r[2].replace("|", "/"), r[3], r[4], r[5], r[6]))
' "${TMPDIR:-/tmp}/release-digest-prs.json" "$FROM" "$TO"
