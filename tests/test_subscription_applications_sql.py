"""Exercise the Decisions receipt and grant transaction on the SQLite grant kernel."""

from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3
import unittest

from test_billing_sql import DAY, REDEEM_SQL, connect, initialize


ROOT = Path(__file__).resolve().parents[1]
RUST = (ROOT / 'crates/billing/src/applications.rs').read_text(encoding='utf-8')
APPLICATIONS = (ROOT / 'migrations/billing/0007_subscription_applications.sql').read_text(encoding='utf-8')
DECISIONS = (ROOT / 'migrations/billing/0008_subscription_application_decisions.sql').read_text(encoding='utf-8')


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
        self.db.executescript(APPLICATIONS)
        self.db.executescript(DECISIONS)

    def submit(self, app_id: str = 'id', owner: str = 'alice', plan: str = 'basic', key: str = 'key') -> None:
        with self.db:
            self.db.execute(query('CREATE'), (app_id, owner, 'app', plan, plan, 30, '["feature"]', plan, key))
            self.db.execute(query('BIND_INTENT'), (owner, key, plan))

    def now(self) -> int:
        return int(self.db.execute('SELECT unixepoch()').fetchone()[0])

    def issue(self, app_id: str = 'id', decision_id: str = 'decision-1', expires: int | None = None) -> None:
        with self.db:
            self.db.execute(
                "UPDATE application_notification_outbox SET decision_id=?,decision_expires_at=?,state='accepted' WHERE application_id=?",
                (decision_id, self.now() + DAY if expires is None else expires, app_id),
            )

    def decide(self, app_id: str = 'id', decision_id: str = 'decision-1', event_id: str = 'event-1',
               *, choice: str = 'approve', note: str | None = None,
               terms: str = '{"basic":"basic"}', submitted: int | None = None) -> int:
        time = self.now() if submitted is None else submitted
        payload = json.dumps((event_id, decision_id, app_id, choice, note, time))
        with self.db:
            return self.db.execute(query('RECORD_DECISION'), (
                event_id, decision_id, app_id, choice, note, terms, time,
                sha256(payload.encode()).hexdigest(),
            )).rowcount

    def outcome(self, event_id: str = 'event-1') -> str:
        return str(self.db.execute('SELECT outcome FROM application_decision_events WHERE event_id=?', (event_id,)).fetchone()[0])

    def status(self, app_id: str = 'id') -> str:
        return str(self.db.execute('SELECT status FROM subscription_applications WHERE id=?', (app_id,)).fetchone()[0])

    def redeem_legacy(self, plan: str = 'basic') -> int:
        current = self.now()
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
        self.issue()
        submitted_at = self.now()
        self.assertEqual(self.decide(submitted=submitted_at), 1)
        self.assertEqual(self.outcome(), 'approved')
        self.assertEqual(self.decide(submitted=submitted_at), 0)
        self.assertEqual(self.decide(event_id='second-event', choice='deny'), 0)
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
        self.assertEqual(self.db.execute('SELECT decided_by_issuer,decided_by_subject FROM subscription_applications').fetchone(),
                         ('urn:moesegfault:billing:decisions', 'decision-1'))
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM application_decision_events').fetchone()[0], 1)

    def test_withdrawal_and_decline_leave_no_grant(self) -> None:
        self.submit()
        self.issue()
        with self.db:
            self.assertEqual(self.db.execute(query('WITHDRAW'), ('id', 'bob')).rowcount, 0)
            self.assertEqual(self.db.execute(query('WITHDRAW'), ('id', 'alice')).rowcount, 1)
        self.assertEqual(self.decide(), 1)
        self.assertEqual(self.outcome(), 'withdrawn')
        self.assertEqual(self.status(), 'withdrawn')
        self.submit('next', key='next')
        self.issue('next', 'decision-2')
        self.assertEqual(self.decide('next', 'decision-2', 'event-2', choice='deny', note='额度已满'), 1)
        self.assertEqual(self.status('next'), 'declined')
        self.assertEqual(self.outcome('event-2'), 'declined')
        self.assertEqual(self.db.execute("SELECT reason FROM subscription_applications WHERE id='next'").fetchone()[0], '额度已满')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM activation_redemptions').fetchone()[0], 0)

    def test_legacy_redemption_before_review_preserves_period_and_receipt(self) -> None:
        self.submit()
        self.issue()
        current = self.redeem_legacy()
        self.assertEqual(self.decide(), 1)
        self.assertEqual(self.outcome(), 'approved')
        self.assertEqual(self.db.execute('SELECT id,current_period_start,current_period_end FROM subscriptions').fetchone(),
                         ('original-subscription', current, current + 37 * DAY))
        earlier = json.loads(self.db.execute("SELECT result_json FROM activation_redemptions WHERE code_hash='legacy'").fetchone()[0])
        self.assertEqual(earlier['current_period_end'], current + 7 * DAY)

    def test_different_active_plan_cannot_create_or_approve_an_application(self) -> None:
        self.submit()
        self.issue()
        self.redeem_legacy('other')
        self.assertEqual(self.decide(), 1)
        self.assertEqual(self.outcome(), 'declined')
        self.assertIn('different plan', self.db.execute('SELECT reason FROM subscription_applications').fetchone()[0])
        self.submit('second', key='second')
        self.assertEqual(self.db.execute('SELECT id,status FROM subscription_applications').fetchall(), [('id', 'declined')])

    def test_changed_or_removed_plan_settles_without_a_grant(self) -> None:
        for i, terms in enumerate(('{"basic":"updated"}', '{}')):
            with self.subTest(terms=terms):
                app_id, decision_id, event_id = f'app-{i}', f'decision-{i}', f'event-{i}'
                self.submit(app_id, owner=('alice', 'bob')[i])
                self.issue(app_id, decision_id)
                self.assertEqual(self.decide(app_id, decision_id, event_id, terms=terms), 1)
                self.assertEqual(self.outcome(event_id), 'declined')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM activation_redemptions').fetchone()[0], 0)
        reasons = [reason for (reason,) in self.db.execute('SELECT reason FROM subscription_applications ORDER BY id')]
        self.assertIn('terms changed', reasons[0])
        self.assertIn('no longer available', reasons[1])

    def test_receipt_requires_exact_handoff_and_submission_window(self) -> None:
        self.submit()
        self.submit('other', owner='bob')
        self.assertEqual(self.decide(), 0)
        submitted_at = self.now()
        self.issue(expires=submitted_at + 1)
        self.issue('other', 'decision-2')
        self.assertEqual(self.decide('other'), 0)
        self.assertEqual(self.decide(submitted=submitted_at + 1), 0)
        self.assertEqual(self.decide(submitted=submitted_at - DAY), 0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM application_decision_events').fetchone()[0], 0)
        # A delivery retry uses the submit timestamp, not the receipt time.
        with self.db:
            self.db.execute("UPDATE subscription_applications SET created_at=? WHERE id='id'", (submitted_at - DAY,))
            self.db.execute("UPDATE application_notification_outbox SET decision_expires_at=? WHERE application_id='id'", (submitted_at,))
        self.assertEqual(self.decide(submitted=submitted_at - 1), 1)
        self.assertEqual(self.status('other'), 'pending')

    def test_grant_failure_rolls_back_approval_and_receipt(self) -> None:
        self.submit()
        self.issue()
        self.db.executescript("CREATE TRIGGER broken_grant BEFORE INSERT ON activation_redemptions BEGIN SELECT RAISE(ABORT, 'fixture'); END;")
        with self.assertRaises(sqlite3.IntegrityError):
            self.decide()
        self.assertEqual(self.status(), 'pending')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM activation_codes').fetchone()[0], 0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM subscriptions').fetchone()[0], 0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM application_decision_events').fetchone()[0], 0)

    def test_migration_requeues_pending_legacy_mail_and_preserves_terminal_history(self) -> None:
        db = connect()
        self.addCleanup(db.close)
        initialize(db)
        db.executescript(APPLICATIONS)
        with db:
            db.execute(query('CREATE'), ('pending', 'alice', 'app', 'basic', 'Basic', 30, '[]', 'basic', 'pending'))
            db.execute(query('CREATE'), ('terminal', 'bob', 'app', 'basic', 'Basic', 30, '[]', 'basic', 'terminal'))
            db.execute(query('WITHDRAW'), ('terminal', 'bob'))
            db.execute("UPDATE application_notification_outbox SET state='accepted',attempt_count=3,message_id='old-delivery',created_at=1")
        db.executescript(DECISIONS)
        rows = db.execute('SELECT application_id,state,attempt_count,message_id,created_at,decision_id,decision_expires_at FROM application_notification_outbox ORDER BY application_id').fetchall()
        self.assertEqual(rows[0][:4], ('pending', 'queued', 0, 'old-delivery'))
        self.assertGreater(rows[0][4], 1)
        self.assertEqual(rows[0][5:], (None, None))
        self.assertEqual(rows[1], ('terminal', 'accepted', 3, 'old-delivery', 1, None, None))
