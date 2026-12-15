#!/usr/bin/env python3
"""Resolve an OpenCode provider API key for the workflow helpers.

Usage: oc-credential.py key <provider> [auth.json]

Reads the legacy auth.json first (entry type "api" or "key"), then the
OpenCode 2.x credential store next to it (opencode.db, table credential).
Prints only the key or an empty line; never logs or prints secrets elsewhere.
"""
import json
import os
import sqlite3
import sys
from urllib.parse import quote

ALIASES = {
    'opencode-go': ('opencode-go', 'opencode'),
    'opencode': ('opencode', 'opencode-go'),
}


def from_auth(path, provider):
    try:
        with open(path, encoding='utf-8') as stream:
            data = json.load(stream)
    except (OSError, ValueError, TypeError):
        return ''
    if not isinstance(data, dict):
        return ''
    for name in ALIASES.get(provider, (provider,)):
        entry = data.get(name)
        if isinstance(entry, dict) and entry.get('type') in ('api', 'key'):
            key = entry.get('key')
            if isinstance(key, str) and key:
                return key
    return ''


def from_db(path, provider):
    db = os.path.join(os.path.dirname(os.path.abspath(path)), 'opencode.db')
    if not os.path.isfile(db):
        return ''
    ids = ALIASES.get(provider, (provider,))
    marks = ','.join('?' for _ in ids)
    try:
        conn = sqlite3.connect('file:%s?mode=ro' % quote(db, safe='/'), uri=True, timeout=2)
        try:
            rows = conn.execute(
                'select integration_id, value from credential '
                'where integration_id in (%s) and (active is null or active=1)' % marks,
                ids).fetchall()
        finally:
            conn.close()
    except sqlite3.Error:
        return ''
    order = {name: i for i, name in enumerate(ids)}
    rows.sort(key=lambda row: order.get(row[0], len(order)))
    for _integration, value in rows:
        try:
            entry = json.loads(value) if isinstance(value, str) else value
        except ValueError:
            continue
        if isinstance(entry, dict) and entry.get('type') in ('api', 'key'):
            key = entry.get('key')
            if isinstance(key, str) and key:
                return key
    return ''


def main():
    if len(sys.argv) not in (3, 4) or sys.argv[1] != 'key':
        raise SystemExit(2)
    provider = sys.argv[2]
    auth = sys.argv[3] if len(sys.argv) == 4 else os.path.expanduser('~/.local/share/opencode/auth.json')
    key = from_auth(auth, provider) or from_db(auth, provider)
    if key:
        print(key)


if __name__ == '__main__':
    main()
