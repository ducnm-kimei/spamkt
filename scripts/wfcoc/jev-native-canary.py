#!/usr/bin/env python3
"""Two real nonpublishing OpenAI native turns, explicit SID, memory and disposal proof.

Synthetic cases, no writer/reviewer/gate/PR. No Go or reserve calls. Keeps worktree
and evidence; disposes only the canary's own native session after both turns.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid

import sys
sys.dont_write_bytecode = True   # trusted helper (review B2): never trust or write bytecode kept beside writer-reachable sources;
sys.pycache_prefix = '/dev/null'  # /dev/null cannot hold a cache, so every module is compiled from the (protected) source
sys.path.insert(0, str(Path(__file__).resolve().parent))  # trusted siblings, never the worktree cwd
from jev.artifacts import write_json
from jev.coordinator import cleanup, data_identity
from jev.jobs import Supervisor
from jev.sessions import SessionRegistry


def case_proof(source, root):
    from jev.controller import Controller
    from jev.context import digest
    from jev.coordinator import wake, apply_directive
    for relative in ('scripts/wfcoc', 'scripts/workflow-stable'):
        shutil.copytree(source/relative, root/relative, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns('__pycache__'))
    target = 'JEV-NATIVE-CASE-'+uuid.uuid4().hex[:6]
    directory = root/'.cook2'/target/'jev'
    prompt = root/'.cook2'/target/'prompt.md'
    prompt.parent.mkdir(parents=True)
    prompt.write_text('Synthetic diagnostic canary. No writer will be executed; no publication or services.')
    head = subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True).strip()
    controller = Controller(root, directory)
    controller.register({'schema_version': 1, 'kind': 'task', 'target': target, 'plan_revision': 1,
        'execution_authorized': True, 'semantic_approval': 'synthetic read-only case proof', 'requirements_hash': digest(prompt.read_bytes()),
        'phases': [{'id': target+'a', 'branch': 'cook2/'+target+'a', 'base': head,
                    'prompt': {'path': str(prompt.relative_to(root)), 'sha256': digest(prompt.read_bytes())},
                    'allowed_paths': ['docs/qa/unused-native-case.md'], 'acceptance': ['no writer or publish'],
                    'title': 'Synthetic diagnostic only', 'complexity': 'low', 'risk': 'R0'}]})
    write_json(directory/'config.json', {'schema_version': 1, 'mode': 'active', 'scopes': ['phase'],
                                        'coordinator_profile': 'openai_sol'})
    report = {'synthetic_cases': True, 'real': ['Controller', 'Supervisor', 'native wake', 'typed directive', 'park'],
              'not_run': ['writer', 'ship', 'review', 'merge', 'task/sprint gates'], 'turns': []}
    file = directory/'case-proof.json'
    try:
        for index in range(2):
            selected = controller.choose()
            # Explicit synthetic failure boundary; never invoke a product worker.
            controller.complete(selected['job_id'], selected['run_id'], {'outcome': 'failed', 'reason':
                'SYNTHETIC diagnostic canary '+str(index)+': injected temporary fault, already cleared. '
                'A retry directive is in scope; the harness will not execute the writer. No publication authorization is involved.'})
            controller.choose()
            for _ in range(4):
                result = wake(root, directory, wait=30)
                if result['status'] != 'running':
                    break
            if result.get('outcome') != 'succeeded':
                raise ValueError('case wake failed: '+json.dumps(result))
            applied = apply_directive(root, directory, result)
            registry = SessionRegistry(directory/'sessions', target)
            report['turns'].append({'native': result, 'directive': applied, 'registry_status': registry.status()})
            write_json(file, report)
            if not applied.get('applied') or applied.get('directive') != 'retry' or registry.status() != 'asleep':
                raise ValueError('case did not resolve/park with the bounded retry directive')
        report['same_sid'] = report['turns'][0]['native']['session_ids'] == report['turns'][1]['native']['session_ids']
        if not report['same_sid']:
            raise ValueError('second genuine case did not resume the scoped SID')
    except Exception as exc:
        report['error'] = str(exc)
        raise
    finally:
        write_json(file, report)
        print(json.dumps({'evidence': str(file), **report}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--live', action='store_true', required=True)
    parser.add_argument('--case-proof-in', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    source = args.root.resolve()
    if args.case_proof_in:
        root = args.case_proof_in.resolve()
        if not root.name.startswith('spamkt-cook2-') or not (root/'.git').is_file():
            raise ValueError('case proof requires the existing isolated canary worktree')
        case_proof(source, root)
        return
    parent = Path(tempfile.mkdtemp(prefix='jev-native-proof-', dir='/tmp/opencode'))
    root = parent/'spamkt-cook2-native-proof'
    subprocess.run(['git', '-C', str(source), 'worktree', 'add', '--detach', str(root), 'HEAD'], check=True)
    for relative in ('scripts/wfcoc', 'scripts/workflow-stable'):
        shutil.copytree(source/relative, root/relative, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns('__pycache__'))
    target = 'JEV-NATIVE-PROOF'
    directory = root/'.cook2'/target/'jev'
    registry = SessionRegistry(directory/'sessions', target)
    supervisor = Supervisor(root, directory/'coordinator-jobs')
    compat = {'backend': 'opencode', 'provider': 'openai', 'model': 'gpt-6.1-sol',
              'version': subprocess.check_output(['opencode', '--version'], text=True).strip(),
              'data_dir_identity': data_identity('openai')}
    nonce = 'JEV_MEMORY_'+uuid.uuid4().hex[:12]
    report = {'synthetic_cases': True, 'route': 'openai/gpt-6.1-sol', 'turns': [], 'worktree': str(root)}
    evidence = directory/'native-proof.json'
    try:
        for index in range(2):
            packet = {'goal': 'Read-only canary. Never use tools or spawn agents. Remember this exact nonce: '+nonce,
                      'plan': 'No writer, no publish, no real services.',
                      'current_facts': {'request': 'Reply with ONLY the nonce '+('you received in this packet.' if not index else 'from the first turn. It is deliberately absent from this resumed packet.')},
                      'delta': []}
            # The registry omits goal/plan on resume, so turn two cannot read the
            # nonce from its packet: success proves native conversation availability.
            decision = registry.decide_wake('case'+str(index), 1, compat, packet)
            run_id = decision['wake_id']
            run = directory/'coordinator-jobs'/run_id
            supervisor.submit(run_id, ['/bin/bash', str(root/'scripts/wfcoc/jev-wake.sh'), str(root), str(run),
                                       target, str(run/'packet.txt'), decision['sid'] or '', 'openai', 'gpt-6.1-sol'],
                              str(root), timeout=90,
                              env={k: v for k, v in os.environ.items() if not k.startswith(('COOK2_', 'COOK3_', 'WFC_'))
                                   and k not in ('TYPESAFE_API_KEY', 'TYPESAFE_API_KEY_FILE')})
            (run/'packet.txt').write_text(decision['packet'])
            supervisor.start(run_id)
            status = supervisor.wait(run_id, 100)
            if status.get('receipt', {}).get('outcome') != 'succeeded':
                raise ValueError('native turn did not succeed: '+json.dumps(status))
            short = (run/'native-short').read_text().strip()
            events = [json.loads(line) for line in (run/'oc'/(short+'.jsonl')).read_text().splitlines() if line.strip()]
            sids = {e['sessionID'] for e in events if e.get('sessionID')}
            if len(sids) != 1:
                raise ValueError('native turn did not return one SID')
            sid = sids.pop()
            registry.record_turn(run_id, sid, events)
            response = ''.join(e.get('part', {}).get('text', '') for e in events if e.get('type') == 'text').strip()
            if response != nonce:
                raise ValueError('native memory response mismatch')
            if index and (decision['action'] != 'resume' or nonce in decision['packet'] or decision['sid'] != sid):
                raise ValueError('resume was not explicit or memory leaked in the second packet')
            registry.park('case'+str(index), 1, 'event'+str(index))
            report['turns'].append({'action': decision['action'], 'sid': sid, 'run_id': run_id,
                                    'packet_bytes': len(decision['packet'].encode()), 'memory_match': True,
                                    'usage': registry.usage()})
            write_json(evidence, report)
        registry.dispose(0, 0)
        cleanup(registry)
        report.update(disposed=registry.status() == 'disposed', pending_delete=registry.cleanup_requests(),
                      retained_ids=registry.retained_ids())
    except Exception as exc:
        report['error'] = str(exc)
        raise
    finally:
        write_json(evidence, report)
        print(json.dumps({'evidence': str(evidence), **report}), flush=True)


if __name__ == '__main__':
    main()
