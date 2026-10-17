"""Shared helpers for scripts/cook-progress.sh (one parser, used by the issue page and the ntfy count)."""
import re

SECTIONS = ("Cần chủ dự án quyết", "Cần chủ dự án xác nhận")
ITEM = re.compile(r"([-*]|\d+\.)\s")


def open_asks(body):
    """Top-level owner questions in a PR body that have no owner answer on the same line yet.

    Answers are appended to the question's own line as "→ Chủ dự án (dd/mm): …" (cook SKILL.md)."""
    asks = []
    for part in re.split(r"(?m)^## ", body or ""):
        name, _, text = part.partition("\n")
        if name.strip() not in SECTIONS:
            continue
        for line in re.sub(r"<!--.*?-->", "", text, flags=re.S).splitlines():
            if not ITEM.match(line) or "Chủ dự án (" in line or "Chủ dự án:" in line:
                continue
            if re.match(r"([-*]|\d+\.)\s*(không có|none)\b", line, re.I):
                continue
            asks.append(line)
    return asks
