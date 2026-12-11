"""Exercise the request/approval transaction on the deployed SQLite grant kernel."""

import json
from pathlib import Path
import re
import sqlite3
import unittest

from test_billing_sql import DAY, REDEEM_SQL, connect, initialize


ROOT = Path(__file__).resolve().parents[1]
RUST = (ROOT / 'crates/billing/src/applications.rs').read_text(encoding='utf-8')
MIGRATION = (ROOT / 'migrations/billing/0007_subscription_applications.sql').read_text(encoding='utf-8')


def query(name: str) -> str:
    match = re.search(rf'const {name}: &str = "([^"\n]+)";', RUST)
    if match is None:
        raise ValueError(f'Missing static Billing statement: {name}')
    return match.group(1)


class ApplicationTests(unittest.TestCase):
    db: sqlite3.Connection

    def setUp(self) -> None:
        self.db = connect()
        self.addCleanup(self.db.close)
        initialize(self.db)
        self.db.executescript(MIGRATION)

    def submit(self, app_id: str = 'id', owner: str = 'alice', plan: str = 'basic', key: str = 'key') -> None:
        with self.db:
            self.db.execute(query('CREATE'), (app_id, owner, 'app', plan, plan, 30, '["feature"]', plan, key))
            self.db.execute(query('BIND_INTENT'), (owner, key, plan))

    def version(self, app_id: str = 'id') -> str:
        return str(self.db.execute('SELECT expected_version FROM subscription_application_review WHERE id=?', (app_id,)).fetchone()[0])

    def approve(self, app_id: str = 'id', plan: str = 'basic', version: str | None = None) -> int:
        with self.db:
            return self.db.execute(query('APPROVE'), (app_id, 'https://identity.example', 'operator', plan, version or self.version(app_id), plan)).rowcount

    def status(self, app_id: str = 'id') -> str:
        return str(self.db.execute('SELECT status FROM subscription_applications WHERE id=?', (app_id,)).fetchone()[0])

    def redeem_legacy(self, plan: str = 'basic') -> int:
        current = int(self.db.execute('SELECT unixepoch()').fetchone()[0])
        with self.db:
            self.db.execute("INSERT INTO activation_codes VALUES('legacy',?, 'app', ?, '[]', ?, ?)",
                            (plan, 7 * DAY, current, current + DAY))
            self.db.execute(REDEEM_SQL, ('legacy', 'alice', 'legacy-key', current, 'original-subscription'))
        return current

    def test_creation_retries_bind_to_one_application_and_one_notification(self) -> None:
        self.submit()
        self.submit('retry')
        self.submit('another', key='another')
        self.submit('mismatch', plan='other', key='mismatch')
        self.assertEqual(self.db.execute('SELECT id FROM subscription_applications').fetchall(), [('id',)])
        self.assertEqual(self.db.execute('SELECT key_hash,application_id FROM subscription_application_intents ORDER BY key_hash').fetchall(), [('another', 'id'), ('key', 'id')])
        self.assertEqual(self.db.execute('SELECT application_id,state FROM application_notification_outbox').fetchall(), [('id', 'queued')])
        self.assertEqual(self.db.execute('SELECT id FROM subscriptions').fetchall(), [])

    def test_approval_is_the_existing_v1_grant_and_retry_does_not_extend(self) -> None:
        self.submit()
        self.assertEqual(self.approve(), 1)
        self.assertEqual(self.approve(), 0)
        self.submit('retry-after-approval')
        self.assertEqual(self.status(), 'approved')
        self.assertEqual(self.db.execute('SELECT id FROM subscription_applications').fetchall(), [('id',)])
        self.assertEqual(self.db.execute('SELECT application_id FROM application_notification_outbox').fetchall(), [('id',)])
        key, payload = self.db.execute('SELECT code_hash,result_json FROM activation_redemptions').fetchone()
        grant = json.loads(payload)
        self.assertEqual(key, 'ops:v1:id')
        self.assertEqual(grant['activation_source'], 'activation_code')
        self.assertEqual(grant['status'], 'active')
        self.assertEqual(grant['current_period_end'] - grant['current_period_start'], 30 * DAY)

    def test_withdrawal_and_decline_leave_no_grant(self) -> None:
        self.submit()
        with self.db:
            self.assertEqual(self.db.execute(query('WITHDRAW'), ('id', 'bob')).rowcount, 0)
            self.assertEqual(self.db.execute(query('WITHDRAW'), ('id', 'alice')).rowcount, 1)
        self.assertEqual(self.approve(), 0)
        self.assertEqual(self.status(), 'withdrawn')
        self.submit('next', key='next')
        with self.db:
            self.assertEqual(self.db.execute(query('DECLINE'), ('next', 'https://identity.example', 'operator', 'Capacity')).rowcount, 1)
        self.assertEqual(self.approve('next'), 0)
        self.assertEqual(self.status('next'), 'declined')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM activation_redemptions').fetchone()[0], 0)

    def test_legacy_redemption_after_review_requires_fresh_quote_and_preserves_period(self) -> None:
        self.submit()
        stale = self.version()
        current = self.redeem_legacy()
        self.assertEqual(self.approve(version=stale), 0)
        self.assertEqual(self.status(), 'pending')
        self.assertEqual(self.approve(), 1)
        self.assertEqual(self.db.execute('SELECT id,current_period_start,current_period_end FROM subscriptions').fetchone(),
                         ('original-subscription', current, current + 37 * DAY))
        earlier = json.loads(self.db.execute("SELECT result_json FROM activation_redemptions WHERE code_hash='legacy'").fetchone()[0])
        self.assertEqual(earlier['current_period_end'], current + 7 * DAY)

    def test_different_active_plan_cannot_create_or_approve_an_application(self) -> None:
        self.submit()
        self.redeem_legacy('other')
        self.assertEqual(self.approve(), 0)
        with self.db:
            self.db.execute(query('WITHDRAW'), ('id', 'alice'))
        self.submit('second', key='second')
        self.assertEqual(self.db.execute('SELECT id,status FROM subscription_applications').fetchall(), [('id', 'withdrawn')])

    def test_grant_failure_rolls_back_approval(self) -> None:
        self.submit()
        self.db.executescript("CREATE TRIGGER broken_grant BEFORE INSERT ON activation_redemptions BEGIN SELECT RAISE(ABORT, 'fixture'); END;")
        with self.assertRaises(sqlite3.IntegrityError):
            self.approve()
        self.assertEqual(self.status(), 'pending')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM activation_codes').fetchone()[0], 0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM subscriptions').fetchone()[0], 0)
