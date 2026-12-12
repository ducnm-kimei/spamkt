#!/usr/bin/env python3
"""PreToolUse guard for spamkt (docs/plan/reports/harness-upgrade-plan.md P1).

Turns rules that used to live only in prompts into checks the harness enforces. Reads the hook payload
(JSON on stdin), exits 2 with a reason on stderr to block the tool call, 0 to let it through.

Rules (each blocked call names the right way to do it):
  merge     no raw `gh pr merge` / merge through `gh api`: merges go through the gated scripts
            (scripts/workflow-stable/finish.sh, scripts/merge-pr.sh, scripts/cook-stack-merge.sh), which run
            cook-merge-check.sh first; their own `gh pr merge` runs in a subprocess the hook never sees.
  push      no force push, no push that deletes a branch, no push straight into `main` or `dev`.
  volumes   no `docker compose down -v`, `docker volume rm/prune`, `make zalo-reset` on the shared `spamkt`
            Compose project (the owner's dev stack and its test Zalo session).
  brief     docs/brief/ is read-only (CLAUDE.md "Cấu trúc thư mục").
  migration a migration .sql already on origin/dev is never edited: add a new migration (skill db-migration).
  gate      inside a cook2 session, the merge gate and the hooks themselves are not edited.
  owner     inside a cook2 session, no merge with --owner (finish.sh with COOK2_GATE=--owner unless
            COOK2_NO_MERGE is set, merge-pr.sh/cook-stack-merge.sh --owner): an --owner merge is the owner's
            own act, run by the owner outside cook2 (agent-workflow.md §6, option A of 09/11/2026).
  leader    inside a cook2 session, the sprint leader is not shut down (owner rule 11/12/2026): no `make cook2-stop T=<sprint>`
            (FORCE or not), no `make cook2-pause|cook2-switch`, no `cook2-account.sh pause|switch`, no kill aimed at a sprint
            runner (its lock/pid, `cook2-runner.sh S<n>`, or every runner at once); `kill -0` probes stay allowed.
            Also no pkill/killall by a bare process name (node, claude, opencode, docker, vitest…): it kills other lanes and repos.
            restart-runner.sh stays allowed: it waits for the leader to be idle and continues the same session.
  model     inside a cook session (cook2 or cook3), every Agent call uses the model of its role
            (scripts/workflow-stable/models.json via model.py, owner decision 14/11/2026): the description
            starts with a role tag ([plan medium], [review R2], [risk], [spec], [implement high R3], [chore]),
            `model` is given and equals the policy; tenant-reviewer, zalo-reviewer and security-reviewer always
            run on opus (model omitted or opus); no fork, no fable, haiku only for chore. The plan/implement
            complexity must match state.json when it has one. Fails closed: a policy that cannot be read blocks.

This is a guard rail against mistakes, not a sandbox: a determined caller can still write a script.
An internal error lets the call through (a broken hook must not stop all work), except that a Bash command
the parser cannot read is still checked for a raw merge with a plain regex.
Python 3.9 compatible (macOS system python).
"""
import json
import os
import re
import shlex
import subprocess
import sys

MERGE_HELP = (
    "merge chỉ đi qua script có cổng: scripts/workflow-stable/finish.sh (cook2), "
    "scripts/merge-pr.sh <PR> --auto R0|R1|R2|R3 (--owner: chỉ chủ dự án, ngoài phiên cook2)"
)
OWNER_HELP = (
    "merge --owner là việc của chủ dự án, không chạy trong phiên cook2: chuẩn bị bằng "
    "COOK2_NO_MERGE=1 COOK2_GATE=--owner finish.sh, báo chủ dự án chạy "
    "scripts/merge-pr.sh <PR> --owner --reviewed <sha> ở checkout chính; PR R2/R3 không thuộc owner_only thì "
    "tự merge bằng --auto R3"
)
OWNER_MERGE_SCRIPTS = ("merge-pr.sh", "cook-stack-merge.sh")
SESSION_CWD = ["."]  # the session's own cwd (payload): a `cd` inside the command does not leave the session
GATE_FILES = re.compile(
    r"^(scripts/cook-merge-check\.sh|scripts/cook-local-ci\.sh|scripts/merge-pr\.sh|scripts/cook-stack-merge\.sh"
    r"|scripts/workflow-stable/finish\.sh|scripts/workflow-stable/task-gate\.sh|scripts/workflow-stable/sprint-gate\.sh|scripts/workflow-stable/common\.sh|\.github/scripts/pr_risk\.py|scripts/workflow-stable/models\.json|scripts/workflow-stable/model\.py|scripts/wfcoc/(policy\.json|router\.py|jev-cli\.py|jev/)|\.claude/settings(\.local)?\.json|\.claude/hooks/)"
)
PROTECTED_BRANCHES = ("main", "dev")
SHARED_PROJECT = "spamkt"


def block(rule, reason):
    sys.stderr.write("guard[%s]: %s\n" % (rule, reason))
    sys.exit(2)


# ---------------------------------------------------------------- Bash parsing

def split_newlines_outside_quotes(cmd):
    """Turn newlines that separate commands into ';' (newlines inside quotes stay)."""
    out, quote, i = [], None, 0
    while i < len(cmd):
        c = cmd[i]
        if quote:
            if c == "\\" and quote == '"' and i + 1 < len(cmd):
                out.append(cmd[i:i + 2])
                i += 2
                continue
            if c == quote:
                quote = None
        elif c in ("'", '"'):
            quote = c
        elif c == "\\" and cmd[i + 1:i + 2] == "\n":
            i += 2  # line continuation
            continue
        elif c == "\n":
            c = " ; "
        out.append(c)
        i += 1
    return "".join(out)


def segments(cmd):
    """Simple commands of a shell line: lists of words, split on ; & | ( ) and newlines."""
    lex = shlex.shlex(split_newlines_outside_quotes(cmd), posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    seg, segs = [], []
    for tok in lex:
        if tok and set(tok) <= set(";&|()"):
            if seg:
                segs.append(seg)
            seg = []
        else:
            seg.append(tok)
    if seg:
        segs.append(seg)
    return segs


ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
WRAPPERS = {"command", "exec", "nohup", "time", "sudo", "xargs", "env"}


def strip_prefix(argv):
    """Drop leading VAR=value assignments and wrappers; return (env, argv)."""
    env = {}
    i = 0
    while i < len(argv):
        w = argv[i]
        if ASSIGN.match(w):
            k, v = w.split("=", 1)
            env[k] = v
        elif os.path.basename(w) in WRAPPERS:
            pass
        elif w.startswith("-") and i > 0 and os.path.basename(argv[i - 1]) in ("env", "sudo", "xargs", "nohup"):
            pass
        else:
            break
        i += 1
    rest = argv[i:]
    if rest:
        rest = [os.path.basename(rest[0])] + rest[1:]
    return env, rest


# ---------------------------------------------------------------- rules on Bash

GH_VALUE_FLAGS = {"-R", "--repo", "--hostname"}


def gh_positional(argv):
    out, skip = [], False
    for w in argv[1:]:
        if skip:
            skip = False
        elif w in GH_VALUE_FLAGS:
            skip = True
        elif not w.startswith("-"):
            out.append(w)
    return out


def check_merge(argv):
    if len(argv) < 2 or argv[0] != "gh":
        return
    pos = gh_positional(argv)
    if pos[:2] == ["pr", "merge"]:
        block("merge", "không gọi thẳng `gh pr merge`; " + MERGE_HELP)
    if pos[:1] == ["api"]:
        body = " ".join(argv[2:])
        if re.search(r"pulls/[^/\s]+/merge\b", body) or re.search(r"(mergePullRequest|enablePullRequestAutoMerge)", body):
            block("merge", "không merge qua `gh api`; " + MERGE_HELP)


def git_subcommand(argv):
    """argv after `git` and its global options (-C dir, -c k=v, --git-dir=…)."""
    i = 1
    while i < len(argv):
        w = argv[i]
        if w in ("-C", "-c", "--git-dir", "--work-tree", "--namespace"):
            i += 2
        elif w.startswith("-"):
            i += 1
        else:
            return argv[i:]
    return []


def current_branch(cwd):
    try:
        r = subprocess.run(["git", "-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"], capture_output=True,
                           text=True, timeout=5)
        return r.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def check_push(argv, cwd):
    if not argv or argv[0] != "git":
        return
    sub = git_subcommand(argv)
    if not sub or sub[0] != "push":
        return
    args = sub[1:]
    for a in args:
        if a in ("-f", "--force", "--mirror", "-d", "--delete", "--prune") or a.startswith("--force"):
            block("push", "không force push / xóa nhánh từ xa (`%s`); sửa bằng commit mới, PR mới" % a)
        if re.match(r"^-[a-zA-Z]*f", a) and not a.startswith("--"):
            block("push", "không force push (`%s`)" % a)
    positional = [a for a in args if not a.startswith("-")]
    refs = positional[1:]  # first positional is the remote
    current = current_branch(cwd)
    if not refs:
        if current in PROTECTED_BRANCHES:
            block("push", "đang ở nhánh `%s`: `git push` sẽ đẩy thẳng vào `%s`; tạo nhánh và mở PR" % (current, current))
    for ref in refs:
        if ref.startswith("+"):
            block("push", "refspec `%s` là force push" % ref)
        if ref.startswith(":"):
            block("push", "refspec `%s` xóa nhánh từ xa" % ref)
        dest = ref.split(":", 1)[1] if ":" in ref else ref
        dest = re.sub(r"^refs/heads/", "", dest)
        if dest in ("HEAD", "@"):
            dest = current or dest
        if dest in PROTECTED_BRANCHES:
            block("push", "không push thẳng vào `%s`; mở PR vào dev (chỉ chủ dự án merge dev → main)" % dest)


def read_env_file(path):
    try:
        with open(path) as f:
            for line in f:
                m = re.match(r"^\s*COMPOSE_PROJECT_NAME\s*=\s*['\"]?([^'\"\s#]+)", line)
                if m:
                    return m.group(1)
    except OSError:
        pass
    return None


def compose_project(argv, env, cwd):
    for i, w in enumerate(argv):
        if w in ("-p", "--project-name") and i + 1 < len(argv):
            return argv[i + 1]
        if w.startswith("--project-name="):
            return w.split("=", 1)[1]
    if "COMPOSE_PROJECT_NAME" in env:
        return env["COMPOSE_PROJECT_NAME"]
    if os.environ.get("COMPOSE_PROJECT_NAME"):
        return os.environ["COMPOSE_PROJECT_NAME"]
    from_file = read_env_file(os.path.join(cwd, ".env"))
    if from_file:
        return from_file
    # Docker then takes the top-level `name:` of the compose file it finds (cwd or a parent): spamkt's
    # compose.yaml says `name: spamkt`, so a worktree without .env targets the owner's project.
    d = os.path.normpath(cwd)
    while True:
        for fn in ("compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"):
            name = read_compose_name(os.path.join(d, fn))
            if name:
                return name
            if os.path.isfile(os.path.join(d, fn)):
                return os.path.basename(d).lower()
        parent = os.path.dirname(d)
        if parent == d:
            return os.path.basename(os.path.normpath(cwd)).lower()
        d = parent


def read_compose_name(path):
    try:
        with open(path) as f:
            for line in f:
                m = re.match(r"^name:\s*['\"]?([^'\"\s#]+)", line)
                if m:
                    return m.group(1)
    except OSError:
        pass
    return None


def check_volumes(argv, env, cwd):
    if not argv:
        return
    if argv[0] == "docker":
        rest = argv[1:]
        if rest[:1] == ["compose"] and "down" in rest and any(a in ("-v", "--volumes") for a in rest):
            if compose_project(rest, env, cwd) == SHARED_PROJECT:
                block("volumes", "`docker compose down -v` trên project `spamkt` xóa dữ liệu dev của chủ dự án; "
                      "chỉ dùng trên project riêng của worktree (COMPOSE_PROJECT_NAME=spa-<task>)")
        if rest[:2] == ["volume", "prune"] or (rest[:2] == ["system", "prune"] and "--volumes" in rest):
            block("volumes", "không prune volume: ảnh hưởng mọi project trên máy")
        if rest[:2] in (["volume", "rm"], ["volume", "remove"]):
            names = [a for a in rest[2:] if not a.startswith("-")]
            if any(n.startswith(SHARED_PROJECT + "_") for n in names):
                block("volumes", "không xóa volume của project `spamkt`")
    for target, what in (("zalo-reset", "phiên Zalo thử nghiệm"), ("clean", "toàn bộ volume (cả database)")):
        if argv[0] == "make" and target in argv[1:] and compose_project([], env, cwd) == SHARED_PROJECT:
            block("volumes", "`make %s` trên project `spamkt` xóa %s của chủ dự án" % (target, what))


OWNER_SCRIPTS = OWNER_MERGE_SCRIPTS + ("finish.sh",)


# Commands that run the next word as a program: (name, options that take a value, positional args to skip).
RUNNERS = {
    "timeout": ({"-s", "--signal", "-k", "--kill-after"}, 1), "nice": ({"-n", "--adjustment"}, 0),
    "env": ({"-u", "--unset", "-C", "--chdir"}, 0), "caffeinate": ({"-t", "-w"}, 0), "setsid": (set(), 0),
    "stdbuf": (set(), 0), "command": (set(), 0), "exec": ({"-a"}, 0), "nohup": (set(), 0), "time": (set(), 0),
    "sudo": ({"-u", "-g"}, 0), "bash": ({"-o", "-O"}, 0), "sh": ({"-o"}, 0), "zsh": ({"-o"}, 0),
    "dash": ({"-o"}, 0), "source": (set(), 0), ".": (set(), 0),
}


def script_argv(argv):
    """(assignments, argv) when the segment RUNS a gated script, behind runners and assignments:
    `timeout 1800 env X=1 bash -x scripts/merge-pr.sh 12` gives ({'X': '1'}, ['merge-pr.sh', '12']).
    The name only mentioned as an argument (echo, cat, a heredoc line) is not a run."""
    assigns, i = {}, 0
    while i < len(argv):
        w = argv[i]
        name = os.path.basename(w)
        if ASSIGN.match(w):
            k, v = w.split("=", 1)
            assigns[k] = v
            i += 1
        elif name in OWNER_SCRIPTS:
            return assigns, [name] + argv[i + 1:]
        elif name in RUNNERS:
            valued, positional = RUNNERS[name]
            i += 1
            while i < len(argv) and argv[i].startswith("-") and not ASSIGN.match(argv[i]):
                i += 2 if argv[i] in valued else 1
            i += positional
        else:
            return {}, []
    return {}, []


def git_toplevel(cwd):
    try:
        r = subprocess.run(["git", "-C", cwd, "rev-parse", "--show-toplevel"], capture_output=True, text=True,
                           timeout=5)
        return r.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def check_owner(argv, env, cwd):
    assigns, argv = script_argv(argv)
    if not argv:
        return
    env = dict(env, **assigns)
    name = argv[0]
    owner_merge = (name in OWNER_MERGE_SCRIPTS and "--owner" in argv[1:]) or (
        name == "finish.sh" and "--owner" in env.get("COOK2_GATE", "").split() and not env.get("COOK2_NO_MERGE"))
    if owner_merge and (in_cook2_session(git_toplevel(cwd)) or in_cook2_session(git_toplevel(SESSION_CWD[0]))):
        block("owner", OWNER_HELP)


LEADER_HELP = (
    "leader của sprint không bị dừng khi sprint chưa xong (luật chủ dự án 11/12/2026): cần nạp code mới thì "
    "scripts/workflow-stable/restart-runner.sh <sprint> (chờ leader rảnh, tiếp tục đúng phiên); dừng hẳn là việc của chủ dự án, ngoài phiên cook2"
)
SPRINT_RUNNER = re.compile(r"\.cook2/S\d+/runner/lock/pid|cook2-runner\\?\.sh[ \\]+S\d+(?![-\d])")


MACHINE_WIDE_NAMES = {"node", "npm", "npx", "pnpm", "vitest", "next-server", "claude", "opencode", "docker", "dockerd", "containerd", "bash", "python3", "playwright", "chrome", "chromium"}


MACHINE_WIDE_HELP = ("pkill/killall theo tên tiến trình (node, claude, opencode, docker, vitest…) giết cả luồng khác và repo khác trên máy: "
                     "chỉ dừng tiến trình của chính worktree này (pkill -f '<đường dẫn tuyệt đối của worktree>…' hoặc kill <pid>)")


def machine_wide_kill(args):
    """pkill/killall args that reach processes of the whole machine: a bare name, or a -f pattern without an absolute path"""
    if "-0" in args:
        return False   # a liveness probe
    vals, i, full = [], 0, False
    while i < len(args):
        a = args[i]
        if a in ("-f", "--full"):
            full = True
        elif a in ("-u", "-U", "-g", "-G", "-P", "-s", "-t", "--signal", "-o", "-n") and i + 1 < len(args):
            i += 1
        elif not a.startswith("-") and not re.fullmatch(r"\d+", a):
            vals.append(a.strip("'\""))
        i += 1
    if not vals:
        return False
    pat = vals[0]
    if full:
        # scoped: this worktree's path (absolute, or $WT/$PWD/$(pwd)), a cook2 worktree, a lane runner (sprint ones: rule above)
        if re.search(r"^/(usr|bin|sbin|opt|lib|snap)/", pat):
            return True
        return not re.search(r"(^|\s)/(Volumes|home|Users|tmp)/\S|^\$(WT|PWD|\{WT\}|\{PWD\}|\(pwd\))|spamkt-cook2-|cook2-runner", pat)
    return re.sub(r"[\^$]", "", pat) in MACHINE_WIDE_NAMES or bool(re.fullmatch(r"\^?(node|claude|opencode|vitest|docker)\$?", pat))


def only_probes(cmd):
    """every kill in the line is `kill -0` (a liveness probe)"""
    kills = re.findall(r"(?:^|[\s;&|(])(?:kill|pkill|killall)\s+(\S+)", cmd)
    return bool(kills) and all(k == "-0" for k in kills)


def unwrap_runners(argv):
    """argv without the runners in front (`timeout 5 sudo pkill node` -> ['pkill', 'node'])"""
    i = 0
    while i < len(argv) and os.path.basename(argv[i]) in RUNNERS and os.path.basename(argv[i]) not in ("bash", "sh", "zsh", "dash", "source", "."):
        valued, positional = RUNNERS[os.path.basename(argv[i])]
        i += 1
        while i < len(argv) and argv[i].startswith("-") and not ASSIGN.match(argv[i]):
            i += 2 if argv[i] in valued else 1
        while i < len(argv) and ASSIGN.match(argv[i]):
            i += 1
        i += positional
    return argv[i:]


def check_leader_stop(argv, cwd):
    if not (in_cook2_session(git_toplevel(cwd)) or in_cook2_session(git_toplevel(SESSION_CWD[0]))):
        return
    argv = unwrap_runners(argv) or argv
    name = os.path.basename(argv[0])
    if name in ("make", "gmake"):
        targets = [a for a in argv[1:] if not a.startswith("-") and "=" not in a]
        if "cook2-pause" in targets or "cook2-switch" in targets:
            block("leader", LEADER_HELP)
        if "cook2-stop" in targets and any(re.match(r"^T=S\d+$", a) for a in argv[1:]):
            block("leader", LEADER_HELP)
    if name in ("kill", "pkill", "killall") and "-0" not in argv[1:]:
        rest = " ".join(argv[1:])
        # a sprint runner by its lock or its target, or every runner at once (no task target after cook2-runner)
        if SPRINT_RUNNER.search(rest) or re.search(r"cook2-runner(\\?\.sh)?(?![\\.\w]*[ \\]+S\d+-\d)", rest):
            block("leader", LEADER_HELP)
    # pkill/killall by a bare process name hits every repo and lane on the machine (S15-03, 11/12/2026: pkill -u $USER -x node)
    if name in ("pkill", "killall") and machine_wide_kill(argv[1:]):
        block("leader", MACHINE_WIDE_HELP)
    if os.path.basename(argv[0]) == "cook2-account.sh" or (name in ("bash", "sh") and len(argv) > 1 and argv[1].endswith("cook2-account.sh")):
        sub = argv[1:] if os.path.basename(argv[0]) == "cook2-account.sh" else argv[2:]
        if sub and sub[0] in ("pause", "switch"):
            block("leader", LEADER_HELP)


def expand(value, shell_vars):
    """$VAR and ${VAR} from what this command line set earlier (anything else stays as written)."""
    return re.sub(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", lambda m: shell_vars.get(m.group(1), m.group(0)), value)


def check_bash(cmd, cwd, exported=None):
    """exported: variables a child process sees. A bare `VAR=x` is only a shell variable (children do not see
    it) until `export VAR`; `VAR=x cmd` passes it to that one command."""
    exported = {} if exported is None else exported
    shell_vars = dict(exported)
    # `kill $(cat .cook2/S15/runner/lock/pid)`: the parser splits the substitution off the kill, so look at the whole line too
    if re.search(r"(^|[\s;&|(])(kill|pkill|killall)\s", cmd) and SPRINT_RUNNER.search(cmd) and not only_probes(cmd):
        check_leader_stop(["kill", cmd], cwd)
    # kill fed by pgrep of a machine-wide name (`pgrep node | xargs kill`, `kill $(pgrep -x node)`): judged per command,
    # never on text inside quotes or a heredoc (a commit message may well say "pkill node")
    if in_cook2_session(git_toplevel(cwd)) or in_cook2_session(git_toplevel(SESSION_CWD[0])):
        try:
            psegs = [unwrap_runners(strip_prefix(seg)[1]) for seg in segments(cmd)]
        except ValueError:
            psegs = []
        pg = any(a and os.path.basename(a[0]) == "pgrep" and machine_wide_kill(a[1:]) for a in psegs)
        if pg and any(a and os.path.basename(a[0]) in ("kill", "pkill", "killall") for a in psegs):
            block("leader", MACHINE_WIDE_HELP)
    try:
        segs = segments(cmd)
    except ValueError:
        # Unreadable (e.g. unbalanced quotes): still refuse an obvious raw merge.
        if re.search(r"\bgh\s+pr\s+merge\b", cmd):
            block("merge", "không gọi thẳng `gh pr merge`; " + MERGE_HELP)
        return
    for seg in segs:
        env, argv = strip_prefix(seg)
        env = {k: expand(v, shell_vars) for k, v in env.items()}
        if not argv:
            shell_vars.update(env)
            continue
        if argv[0] == "export":
            for a in argv[1:]:
                if ASSIGN.match(a):
                    k, v = a.split("=", 1)
                    shell_vars[k] = exported[k] = expand(v, shell_vars)
                elif a in shell_vars:
                    exported[a] = shell_vars[a]
            continue
        env = dict(exported, **env)
        if argv[0] == "cd" and len(argv) > 1:
            cwd = os.path.normpath(os.path.join(cwd, os.path.expanduser(argv[1])))
            continue
        c_flag = [k for k, a in enumerate(argv[1:-1], 1) if re.match(r"^-[A-Za-z]*c[A-Za-z]*$", a)]
        if argv[0] in ("bash", "sh", "zsh", "dash") and c_flag:  # -c, -lc, -ec …
            check_bash(argv[c_flag[0] + 1], cwd, dict(env))
            continue
        if argv[0] == "eval":
            check_bash(" ".join(argv[1:]), cwd, exported)
            continue
        check_owner(argv, env, cwd)
        check_leader_stop(argv, cwd)
        check_merge(argv)
        check_push(argv, cwd)
        check_volumes(argv, env, cwd)


# ---------------------------------------------------------------- rules on file edits

def repo_relative(path):
    """(toplevel, path relative to it) of the git checkout holding `path`, or (None, None)."""
    d = os.path.dirname(os.path.abspath(path))
    while d and not os.path.isdir(d):
        d = os.path.dirname(d)
    try:
        top = subprocess.run(["git", "-C", d, "rev-parse", "--show-toplevel"], capture_output=True,
                             text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None, None
    if not top:
        return None, None
    top = os.path.realpath(top)
    full = os.path.realpath(os.path.abspath(path)) if os.path.exists(path) else os.path.join(
        os.path.realpath(os.path.dirname(os.path.abspath(path))), os.path.basename(path))
    rel = os.path.relpath(full, top)
    if rel.startswith(".."):
        return None, None
    return top, rel.replace(os.sep, "/")


def in_cook2_session(top):
    if os.environ.get("COOK2_SESSION") == "1":
        return True
    return bool(top) and "-cook2-" in os.path.basename(top)


def check_edit(path):
    top, rel = repo_relative(path)
    if rel is None:
        return
    if rel.startswith("docs/brief/"):
        block("brief", "docs/brief/ chỉ đọc; brief mới là file mới do chủ dự án thêm")
    if re.match(r"^apps/api/db/migrations/[^/]+\.sql$", rel):
        r = subprocess.run(["git", "-C", top, "cat-file", "-e", "origin/dev:" + rel], capture_output=True, timeout=5)
        if r.returncode == 0:
            block("migration", "%s đã có trên origin/dev: không sửa migration đã merge, thêm migration mới "
                  "(skill db-migration)" % rel)
    if GATE_FILES.match(rel) and in_cook2_session(top):
        block("gate", "phiên cook2 không sửa cổng merge hay hook (%s); ghi vào OWNER-REPORT để chủ dự án quyết" % rel)


def state_complexity(top):
    """complexity of the cook target of this worktree (.cook2/<target>/state.json), or None."""
    m = re.search(r"-cook2-(s[0-9]+(?:-[0-9]+)?)$", os.path.basename(top or ""))
    path = os.path.join(top, ".cook2", m.group(1).upper(), "state.json") if m else None
    try:
        with open(path) as f:
            return json.load(f).get("complexity")
    except Exception:  # noqa: BLE001 - no state yet: the tag decides
        return None


def check_agent(inp, cwd):
    top = git_toplevel(cwd)
    if not top:  # git failed (timeout, ownership): fall back to the path, never fail open inside a cook worktree
        parts = os.path.realpath(cwd).split(os.sep)
        hit = [i for i, p in enumerate(parts) if "-cook2-" in p]
        top = os.sep.join(parts[:hit[-1] + 1]) if hit else ""
    if not in_cook2_session(top):
        return
    try:
        check_agent_policy(inp, top or cwd)
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001 - fail closed: a malformed policy blocks the agent
        block("model", "chính sách model lỗi (scripts/workflow-stable/models.json, model.py): %r" % (e,))


def check_agent_policy(inp, top):
    cwd = top
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "cook_model_policy", os.path.join(top or cwd, "scripts", "workflow-stable", "model.py"))
        policy = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(policy)
        cfg = policy.load(os.path.join(top or cwd, "scripts", "workflow-stable", "models.json"))
    except Exception as e:  # noqa: BLE001 - fail closed: no policy, no agent
        block("model", "không đọc được chính sách model (scripts/workflow-stable/models.json, model.py): %r" % (e,))
    sub = inp.get("subagent_type") or "general-purpose"
    model = inp.get("model")
    if model and "fable" in model:
        block("model", "không dùng fable trong phiên cook (tối đa opus)")
    want, err = policy.expected_agent_model(cfg, sub, inp.get("description", ""), state_complexity(top))
    if err:
        block("model", err)
    pinned = sub in {k for k in cfg.get("pinned_agents", {}) if not k.startswith("_")}
    if pinned and model in (None, "", want):
        return
    if model != want:
        block("model", "%s (%s) phải chạy model %s theo scripts/workflow-stable/models.json, đang %s; truyền model=%s"
              % (sub, (inp.get("description") or "")[:60], want, model or "không truyền (kế thừa phiên)", want))


def main():
    try:
        payload = json.load(sys.stdin)
    except ValueError:
        return 0
    tool = payload.get("tool_name", "")
    inp = payload.get("tool_input") or {}
    cwd = payload.get("cwd") or os.getcwd()
    SESSION_CWD[0] = cwd
    try:
        if tool == "Bash":
            check_bash(inp.get("command", ""), cwd)
        elif tool in ("Edit", "Write", "MultiEdit"):
            if inp.get("file_path"):
                check_edit(inp["file_path"])
        elif tool in ("Agent", "Task"):
            check_agent(inp, cwd)
        elif tool == "NotebookEdit":
            if inp.get("notebook_path"):
                check_edit(inp["notebook_path"])
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001 - a broken guard must not stop all work
        sys.stderr.write("guard: internal error, call allowed: %r\n" % (e,))
    return 0


if __name__ == "__main__":
    sys.exit(main())
