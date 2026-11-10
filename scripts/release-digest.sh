#!/usr/bin/env bash
# Batch review for the owner before merging dev -> main (agent-workflow.md §6 "Luật P5"). Read-only: it only
# reads git and GitHub (gh pr list/view, gh api GET), it never merges or writes anything.
#
#   scripts/release-digest.sh [<from-ref> [<to-ref>]]   # default origin/main origin/dev
#
# The range assumes dev -> main keeps dev's commits (merge commit). After a squash into main, pass the dev
# commit of the last release as <from-ref>.
#
# Prints Markdown: every PR squash-merged into dev in from..to, plus the stacked children that were merged into
# those PRs' branches (cook-stack-merge.sh), R3 first. Per PR: labels; review = an approving/changes review, an
# inline review comment, or a comment with a line starting with "Review" (bot comments that only mention the
# word do not count; a bare ".cook2/…/review-….md" path does not count); security review = "sạch" only for a
# comment shaped like the R3 gate wants (first line "[security-review <sha7>]", line "Kết luận: sạch").
# A GitHub read that fails prints LỖI for that PR and the script exits 1.
set -uo pipefail
FROM=${1:-origin/main} TO=${2:-origin/dev}
cd "$(git rev-parse --show-toplevel)" || exit 2
git fetch -q origin || { echo "release-digest: git fetch failed" >&2; exit 2; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
git log --format=%s "$FROM..$TO" | sed -nE 's/.*\(#([0-9]+)\)$/\1/p' | sort -un > "$tmp/squashed"
[ -s "$tmp/squashed" ] || { echo "Không có PR nào trong $FROM..$TO."; exit 0; }
gh pr list --state merged --limit 3000 --json number,title,labels,mergedAt,baseRefName,headRefName > "$tmp/prs.json" \
  || { echo "release-digest: gh pr list failed" >&2; exit 2; }
python3 - "$tmp/prs.json" "$tmp/squashed" "$FROM" "$TO" <<'PY'
import json, re, subprocess, sys
prs = {p["number"]: p for p in json.load(open(sys.argv[1]))}
chosen = {int(l) for l in open(sys.argv[2]) if l.strip()}
# Stacked children: merged into the head branch of a PR already chosen (repeat for deeper stacks).
while True:
    heads = {prs[n]["headRefName"] for n in chosen if n in prs}
    more = {n for n, p in prs.items() if p["baseRefName"] in heads and p["baseRefName"] != "dev" and n not in chosen}
    if not more:
        break
    chosen |= more
REVIEW_LINE = re.compile(r"(?im)^\W*review\b")
errors, rows = 0, []
for n in sorted(chosen):
    p = prs.get(n, {"title": "?", "labels": [], "mergedAt": "", "baseRefName": "?"})
    labels = [l["name"] for l in p["labels"]]
    risk = next((l.split(":")[1] for l in labels if l.startswith("risk:")), "-")
    review = security = "—"
    if risk in ("R2", "R3", "-") or "needs-owner" in labels or "owner-spot-check" in labels:
        v = subprocess.run(["gh", "pr", "view", str(n), "--json", "comments,reviews"], capture_output=True, text=True)
        c = subprocess.run(["gh", "api", "repos/{owner}/{repo}/pulls/%d/comments" % n, "--jq", "length"],
                           capture_output=True, text=True)
        if v.returncode or c.returncode or not c.stdout.strip().isdigit():
            errors += 1
            review = security = "LỖI"
        else:
            d = json.loads(v.stdout)
            bodies = [x["body"] for x in d["comments"]] + [x["body"] for x in d["reviews"]]
            real = [b for b in bodies if b.strip() and not re.fullmatch(r"\s*\S+\.md\s*", b)]
            reviewed = (int(c.stdout) > 0 or any(r["state"] in ("APPROVED", "CHANGES_REQUESTED") for r in d["reviews"])
                        or any(REVIEW_LINE.search(b) for b in real))
            review = "có" if reviewed else "**THIẾU**"
            marks = [b for b in bodies if b.strip().startswith("[security-review ")]
            security = ("sạch" if any(re.search(r"(?m)^Kết luận: sạch\s*$", b) for b in marks)
                        else "có phát hiện" if marks else "không")
    stacked = "" if p["baseRefName"] == "dev" else " (con của chồng, base %s)" % p["baseRefName"]
    rows.append((risk, n, p["title"][:80] + stacked, ",".join(l for l in labels if not l.startswith("risk:")),
                 review, security, p["mergedAt"][:10]))
order = {"R3": 0, "R2": 1, "-": 2, "R1": 3, "R0": 4}
rows.sort(key=lambda r: (order.get(r[0], 5), r[1]))
print("# Duyệt theo lô %s..%s: %d PR\n" % (sys.argv[3], sys.argv[4], len(rows)))
print("Thiếu review: %d · Chưa có nhãn mức: %d · R3: %d · R2: %d · Lỗi đọc GitHub: %d\n" % (
    sum(r[4] == "**THIẾU**" for r in rows), sum(r[0] == "-" for r in rows),
    sum(r[0] == "R3" for r in rows), sum(r[0] == "R2" for r in rows), errors))
print("| Mức | PR | Tiêu đề | Nhãn | Review | Security review | Merge |")
print("| --- | --- | --- | --- | --- | --- | --- |")
for r in rows:
    print("| %s | #%d | %s | %s | %s | %s | %s |" % (r[0], r[1], r[2].replace("|", "/"), r[3], r[4], r[5], r[6]))
sys.exit(1 if errors else 0)
PY
