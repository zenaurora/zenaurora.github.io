"""第十二课选读。两个临时 SQLite 库分别扮演调度程序和通知服务。
运行 python3 outbox.py。重放只写本地表，不发送消息。
"""
from contextlib import closing, contextmanager
from pathlib import Path
import sqlite3
import tempfile


@contextmanager
def writer(path):
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        db.execute("BEGIN IMMEDIATE")
        try:
            yield db
            db.execute("COMMIT")
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise


def initialize(source, receiver):
    with writer(source) as db:
        db.execute("CREATE TABLE jobs (id TEXT PRIMARY KEY, result TEXT)")
        db.execute("INSERT INTO jobs VALUES ('J7', NULL)")
        db.execute("""CREATE TABLE outbox (
            event_id TEXT PRIMARY KEY, body TEXT NOT NULL, sent INTEGER DEFAULT 0
        )""")
    with writer(receiver) as db:
        db.execute("CREATE TABLE seen (event_id TEXT PRIMARY KEY, body TEXT NOT NULL)")
        db.execute("CREATE TABLE feed (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")


def complete(path):
    # 省略主课已做的轮次、身份及版本检查。只在第一次接受结果时插入待发事件。
    with writer(path) as db:
        changed = db.execute(
            "UPDATE jobs SET result='build' WHERE id='J7' AND result IS NULL"
        ).rowcount
        if changed:
            db.execute("INSERT INTO outbox(event_id, body) VALUES ('J7:done', 'build')")


def receive(path, event_id, body, deduplicate):
    with writer(path) as db:
        if deduplicate:
            added = db.execute("""
                INSERT INTO seen(event_id, body) VALUES (?, ?)
                ON CONFLICT(event_id) DO NOTHING
            """, (event_id, body)).rowcount
            if not added:
                saved = db.execute(
                    "SELECT body FROM seen WHERE event_id=?", (event_id,)
                ).fetchone()
                if saved != (body,):
                    raise ValueError("同一事件号的内容发生了变化")
                return
        db.execute("INSERT INTO feed(body) VALUES (?)", (body,))


def dispatch(source, receiver, deduplicate, lose_ack):
    with writer(source) as db:
        row = db.execute("SELECT event_id, body FROM outbox WHERE sent=0").fetchone()
    if row is None:
        return False
    # 模拟一次远程调用。接收端已独立提交，发送端还没记 sent。
    receive(receiver, row[0], row[1], deduplicate)
    if not lose_ack:
        with writer(source) as db:
            db.execute("UPDATE outbox SET sent=1 WHERE event_id=?", (row[0],))
    return True


def demo(deduplicate, lose_ack):
    with tempfile.TemporaryDirectory() as work:
        source = Path(work) / "jobs.db"
        receiver = Path(work) / "feed.db"
        initialize(source, receiver)
        complete(source)
        complete(source)
        sent = dispatch(source, receiver, deduplicate, lose_ack)
        retried = dispatch(source, receiver, deduplicate, False)
        assert sent and retried == lose_ack
        with writer(source) as db:
            assert db.execute("SELECT * FROM outbox").fetchall() == [("J7:done", "build", 1)]
        with writer(receiver) as db:
            count = db.execute("SELECT count(*) FROM feed").fetchone()[0]
        assert count == (2 if lose_ack and not deduplicate else 1)
        print("丢确认", lose_ack, "去重", deduplicate, "投递", 1 + retried, "通知栏", count)
        if deduplicate:
            try:
                receive(receiver, "J7:done", "other", True)
            except ValueError:
                pass
            else:
                raise AssertionError("同一事件号的冲突应被拒绝")


if __name__ == "__main__":
    for lost in (False, True):
        for dedup in (False, True):
            demo(dedup, lost)
