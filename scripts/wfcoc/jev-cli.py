#!/usr/bin/env python3
"""Jev tooling. Model routing is opt-in; no autonomous merge/spawn commands here."""
import argparse
import json
from pathlib import Path
import sys
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
import router
from jev.artifacts import read_json, write_json
from jev.context import render
from jev.engine import SUPPORTED_SCOPES, resolve_run, settings
from jev.state import Store
from jev.controller import Controller
from jev.runtime import Runtime
from jev import production


def emit(value):
    print(json.dumps(value, ensure_ascii=False, allow_nan=False))


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "resolve":
        # Same role inputs as router.py; paid assessment is inside the helper,
        # not an extra coordinator tool turn. Resolve/order consume this once.
        emit(resolve_run(router.load(), router.parse(sys.argv[2:])))
        return
    p = argparse.ArgumentParser(description=__doc__)
    commands = p.add_subparsers(dest="command", required=True)
    configure = commands.add_parser("configure")
    configure.add_argument("--state-dir", required=True)
    configure.add_argument("--mode", choices=("off", "shadow", "active"), default="off")
    configure.add_argument("--scopes", default="model,code_model")
    configure.add_argument("--profiles", default="go_flash,go_glm53,claude_haiku55,claude_sonnet55,claude_opus55")
    configure.add_argument('--coordinator-profile', choices=('go_flash', 'go_glm53', 'openai_sol'))
    for name in ('status', 'board', 'recommend-models'):
        status = commands.add_parser(name)
        status.add_argument('--state-dir', required=True)
        status.add_argument('--root', default='.')
        if name == 'recommend-models':
            status.add_argument('--case-id', required=True)
            status.add_argument('--question', action='store_true', help='Emit a native OpenCode single-choice form')
    for name in ("register", "authorize", "tick", "case", "patch", "stop", "resume", "wake", "reopen-quota",
                 "publication-register", "publication-revoke", "publication-template"):
        command = commands.add_parser(name)
        command.add_argument("--root", required=True)
        command.add_argument("--state-dir", required=True)
        if name == 'publication-register':
            command.add_argument('--grant-file', required=True)
        if name == 'publication-template':
            command.add_argument('--repository', required=True)
            command.add_argument('--mode', choices=('production', 'trial'), default='production')
            command.add_argument('--base-branch')
            command.add_argument('--base-sha')
            command.add_argument('--tooling-sha')
        if name == 'tick':
            command.add_argument('--publication-file')
        if name == 'register':
            command.add_argument("--manifest", required=True)
        if name == 'patch':
            command.add_argument('--candidate', required=True)
        if name in ("patch", "case", 'reopen-quota'):
            command.add_argument("--revision", type=int, required=True)
        if name == 'reopen-quota':
            command.add_argument('--case-id', required=True)
        if name == "authorize":
            command.add_argument("--plan-hash", required=True)
        if name in ("tick", "wake"):
            command.add_argument("--wait", type=float, default=0)
        if name == "case":
            command.add_argument("--case-id", required=True)
            command.add_argument("--directive", choices=("retry", "resume", "defer", "escalate", "fix", "select_model", "wait_quota"), required=True)
            command.add_argument("--trigger-file")
    event = commands.add_parser("event")
    event.add_argument("--state-dir", required=True)
    event.add_argument("--id", required=True)
    event.add_argument("--payload-file", required=True)
    context = commands.add_parser("context")
    context.add_argument("--root", required=True)
    context.add_argument("--contract", required=True)
    context.add_argument("--facts", required=True)
    context.add_argument("--out-dir", required=True)
    args = p.parse_args()
    if args.command == "configure":
        scopes = list(filter(None, args.scopes.split(",")))
        profiles = list(filter(None, args.profiles.split(",")))
        policy = router.load()
        if not set(scopes) <= SUPPORTED_SCOPES:
            raise ValueError('supported scopes: '+', '.join(sorted(SUPPORTED_SCOPES)))
        if not profiles or not set(profiles) <= set(policy["jev_profiles"]):
            raise ValueError("unknown or empty model profile list")
        if any(not policy["jev_profiles"][name].get("enabled") or policy["jev_profiles"][name].get("fallback_only")
               or policy["jev_profiles"][name].get("rescue_only")
               for name in profiles):
            raise ValueError("profile provider/qualification is not ready in policy.json")
        value = {"schema_version": 1, "mode": args.mode, "scopes": scopes, "profiles": profiles}
        if args.coordinator_profile:
            value['coordinator_profile'] = args.coordinator_profile
        write_json(Path(args.state_dir) / "config.json", value)
        emit(value)
    elif args.command == 'recommend-models':
        proposal = Controller(args.root, args.state_dir).recommend_models(args.case_id)
        if args.question:
            from jev.quota import model_question
            emit(model_question(proposal))
        else:
            emit(proposal)
    elif args.command == 'board':
        from jev.quota import board
        print(board(Controller(args.root, args.state_dir).read()))
    elif args.command == "status":
        state = Store(args.state_dir).read()
        cfg = settings(args.state_dir)
        registered = production.registered(args.state_dir)
        registered_mode = None
        if registered is not None:
            try:
                registered_mode = production.action_of(registered)
            except ValueError:
                registered_mode = 'unreadable'
        enabled = cfg['mode'] == 'active' and bool(set(cfg['scopes']) & {'phase', 'leader', 'planning_return'}) and 'manifest' in state
        flow = Path(args.state_dir).parent/'flow'
        callbacks = enabled and flow.exists() and flow.read_text().strip() == 'wfcoc'
        emit({"config": cfg, "revision": state["revision"],
              "workflow": Controller(args.root, args.state_dir).read() if "manifest" in state else None,
              "pending_events": sum(e["status"] == "pending" for e in state["events"].values()),
              "capabilities": {"task_model_assessment": True, "context_rendering": True,
                               "supervised_writer": True, "publication": registered is not None,
                               "explicit_native_wake": True,
                                "autonomous_callbacks": callbacks, "native_task_resume": enabled,
                                'runner_callbacks_implemented': True, 'atomic_plan_content_repair': True,
                                'sprint_task_amendment': True, 'red_checkpoint': True,
                                'native_resume_implemented': True, 'scoped_native_disposal': True,
                                'live_merge_e2e_qualified': False,
                                # An external owner-private grant is required for any effect; default is deny.
                                # production = reviewed dev merge via finish.sh; trial = ship+review on one exact
                                # feature base; a trial grant listing the finish effect squashes into that feature base only
                                # (make wfcoc TRIAL_GRANT=...), a ship-only trial grant keeps finish a typed boundary.
                                'publication_mode': 'external_grant_required',
                                'publication_registered_mode': registered_mode,
                                'publication_trial_finish': 'supported_with_registered_trial_grant'}})
    elif args.command in ("register", "authorize", "tick", "case", "patch", "stop", "resume", "wake", 'reopen-quota',
                          "publication-register", "publication-revoke", "publication-template"):
        controller = Controller(args.root, args.state_dir)
        if args.command == 'reopen-quota':
            from jev.quota import reopen
            emit(reopen(controller, args.case_id, args.revision))
        elif args.command == "publication-register":
            emit(production.register(args.root, args.state_dir, args.grant_file, controller.read()))
        elif args.command == "publication-revoke":
            emit(production.revoke(args.state_dir))
        elif args.command == "publication-template":
            if args.mode == 'trial' and not (args.base_branch and args.base_sha):
                raise ValueError('a trial template needs --base-branch and --base-sha')
            if args.mode == 'trial' and not args.tooling_sha:
                raise ValueError('a trial template needs --tooling-sha (the pinned candidate tooling commit C)')
            emit(production.template(controller.read(), args.repository, args.mode, args.base_branch, args.base_sha,
                                     args.tooling_sha))
        elif args.command == "register":
            emit(controller.register(read_json(args.manifest)))
        elif args.command == "authorize":
            view = controller.authorize(args.plan_hash)
            if view['manifest']['kind'] == 'task':   # the leader's authorization of a stand-alone task plan (14/12/2026)
                production.record_approved(controller.root, view['manifest']['target'], view['manifest_hash'])
            emit(view)
        elif args.command == "patch":
            from jev.repair import publish
            from jev.semantic import check_patch
            from jev.executor import Executor
            import os
            import uuid
            candidate = read_json(args.candidate)
            check_dir = Path(args.state_dir)/'content-checks'/uuid.uuid4().hex
            check_dir.mkdir(parents=True)
            env = {k: v for k, v in os.environ.items() if not k.startswith(('COOK2_', 'COOK3_', 'WFC_'))
                   and k not in ('TYPESAFE_API_KEY', 'TYPESAFE_API_KEY_FILE')}
            approval = check_patch(Executor(args.root, args.state_dir), candidate, check_dir, env)
            write_json(check_dir/'approval.json', approval)
            emit(publish(controller, args.revision, candidate, approval))
        elif args.command == "case":
            before = controller.read()
            result = controller.resolve_case(args.case_id, args.directive, args.revision,
                                             read_json(args.trigger_file) if args.trigger_file else None)
            emit(result)
        elif args.command == "tick":
            emit(Runtime(args.root, args.state_dir, controller=controller,
                         publication_file=args.publication_file).tick(args.wait))
        elif args.command == "wake":
            from jev.coordinator import wake
            if not 0 <= args.wait <= 30:
                raise ValueError("wake wait must be between 0 and 30 seconds")
            emit(wake(args.root, args.state_dir, args.wait))
        elif args.command == "stop":
            emit(Runtime(args.root, args.state_dir, controller=controller).stop())
        else:
            runtime = Runtime(args.root, args.state_dir, controller=controller)
            runtime.supervisor.resume()
            native = Path(args.state_dir) / "coordinator-jobs"
            if native.is_dir():
                from jev.jobs import Supervisor
                Supervisor(Path(args.root).resolve(), native).resume()
            emit({"status": "resumed"})
    elif args.command == "event":
        emit(Store(args.state_dir).event(args.id, read_json(args.payload_file)))
    elif args.command == "context":
        result = render(args.root, read_json(args.contract), read_json(args.facts))
        directory = Path(args.out_dir)
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        output = directory / (result["phase_id"] + "-" + result["sha256"] + ".md")
        # O_EXCL preserves the pinned context of an already-running attempt.
        try:
            with output.open("x", encoding="utf-8") as stream:
                stream.write(result["text"])
        except FileExistsError:
            if output.is_symlink() or output.read_text() != result["text"]:
                raise ValueError("immutable context artifact conflict")
        emit({k: v for k, v in {**result, "path": str(output)}.items() if k != "text"})


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as exc:
        print("jev-cli: " + str(exc), file=sys.stderr)
        sys.exit(2)
