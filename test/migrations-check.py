#!/usr/bin/env python3
"""Migration path verification (offline, stdlib sqlite3 only).

Proves the three supported paths converge on the same schema:
  fresh : schema.sql alone (new deployments)
  v7    : v7 schema (from git commit e33f0f7) + migrate-v4.sql + migrate-v5.sql
  v8    : v7 schema + migrate-v4.sql (as shipped in the v8 zip) + migrate-v5.sql
v4 is immutable after shipping; v5 is the incremental migration.
Run: python3 test/migrations-check.py   (needs git for the v7 baseline)
"""
import sqlite3, subprocess, sys

def run_sql(db, sql):
    db.executescript(sql)

def shape(db):
    # Column ORDER is not significant for D1 (ALTER TABLE appends); compare name/type/default sets.
    out = {}
    for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
        cols = sorted((r[1], r[2], r[4]) for r in db.execute(f"PRAGMA table_info({table})"))
        idx = sorted(r[0] for r in db.execute(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=? AND name NOT LIKE 'sqlite_%'", (table,)))
        out[table] = (cols, idx)
    return out

passed = failed = 0
def ok(name, cond):
    global passed, failed
    passed, failed = passed + cond, failed + (not cond)
    print(('PASS' if cond else 'FAIL') + ' ' + name)

schema_now = open('schema.sql').read()
schema_v7 = subprocess.run(['git', 'show', 'e33f0f7:schema.sql'], capture_output=True, text=True, check=True).stdout
v4 = open('migrate-v4.sql').read()
v5 = open('migrate-v5.sql').read()
v6 = open('migrate-v6.sql').read()
ok('migrate-v4 is immutable (matches the shipped v8 bytes)',
   subprocess.run(['git', 'show', '8bfe7b1:migrate-v4.sql'], capture_output=True, text=True).stdout == v4)

dbs = {}
for name, scripts in {
    'fresh': [schema_now],
    'v7->v4->v5->v6': [schema_v7, v4, v5, v6],
    'v8(v4 applied)->v5->v6': [schema_v7, v4, v5, v6],
}.items():
    db = sqlite3.connect(':memory:')
    for s in scripts:
        run_sql(db, s)
    dbs[name] = shape(db)

ok('v7 upgrade path converges with fresh schema', dbs['v7->v4->v5->v6'] == dbs['fresh'])
ok('v8 upgrade path converges with fresh schema', dbs['v8(v4 applied)->v5->v6'] == dbs['fresh'])
cols = {c[0] for c in dbs['fresh']['orders'][0]}
ok('orders has download_token_hash and send_started_at', 'download_token_hash' in cols and 'send_started_at' in cols)
ok('rate_limits + operator_actions tables exist', 'rate_limits' in dbs['fresh'] and 'operator_actions' in dbs['fresh'])

# v4 pre-check semantics: applying v4 twice must fail loudly (run-once), which the documented
# pre-check (SELECT download_token_hash ... LIMIT 1) detects beforehand.
db = sqlite3.connect(':memory:')
run_sql(db, schema_v7)
run_sql(db, v4)
try:
    run_sql(db, v4)
    ok('double-apply of v4 is rejected', False)
except sqlite3.OperationalError:
    ok('double-apply of v4 is rejected', True)

print(f'\n{passed} passed, {failed} failed')
sys.exit(1 if failed else 0)
