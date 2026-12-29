"""Firecracker 第十二课。只测试宿主的结果登记和待清理清单。

python3 sandbox-job.py
只用标准库，临时目录退出即清理。没有启动虚机，也没有执行客体命令。
"""
from contextlib import closing, contextmanager
from pathlib import Path
import sqlite3
import tempfile


@contextmanager
def transaction(path):
    # 每次重新连库，模拟上一轮处理消息的进程已经退出。
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        db.execute("BEGIN IMMEDIATE")
        try:
            yield db
            db.execute("COMMIT")
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise


def seed(path):
    with transaction(path) as db:
        db.execute("""CREATE TABLE jobs (
            job_id TEXT PRIMARY KEY,
            version TEXT NOT NULL,
            attempt INTEGER NOT NULL,
            result TEXT
        )""")
        db.execute("""CREATE TABLE sandboxes (
            job_id TEXT, attempt INTEGER, state TEXT NOT NULL,
            PRIMARY KEY (job_id, attempt)
        )""")
        db.execute("INSERT INTO jobs VALUES ('J7', 'v17', 1, NULL)")
        db.execute("INSERT INTO sandboxes VALUES ('J7', 1, 'active')")


def retire(db, job, attempt):
    db.execute("""UPDATE sandboxes SET state='pending'
                  WHERE job_id=? AND attempt=? AND state='active'""", (job, attempt))


def submit(path, job, attempt, version, result):
    # 假设上层已将连接绑定到任务和尝试、核对版本、校验输出格式及长度。
    if not isinstance(result, str):
        raise ValueError("需要文本结果")
    with transaction(path) as db:
        changed = db.execute("""
            UPDATE jobs SET result=?
            WHERE job_id=? AND attempt=? AND version=? AND result IS NULL
        """, (result, job, attempt, version)).rowcount
        if changed:
            retire(db, job, attempt)
            return "COMMITTED"
        row = db.execute("""SELECT attempt, version, result FROM jobs
                            WHERE job_id=?""", (job,)).fetchone()
        if row is None or row[:2] != (attempt, version):
            return "STALE"
        return "COMMITTED" if row[2] == result else "CONFLICT"


def timeout(path, job, attempt):
    # 只有仍在等待本轮结果时，才能把登记权交给下一轮。
    with transaction(path) as db:
        changed = db.execute("""UPDATE jobs SET attempt=attempt+1
                                WHERE job_id=? AND attempt=? AND result IS NULL""",
                             (job, attempt)).rowcount
        if not changed:
            return "NO_RETRY"
        retire(db, job, attempt)
        db.execute("INSERT INTO sandboxes VALUES (?, ?, 'active')", (job, attempt + 1))
        return "RETRY"


def mark_released(path, job, attempt):
    # 模型约定：外部回收器核对了实例身份，确认资源已回收，才可调用。
    with transaction(path) as db:
        db.execute("""UPDATE sandboxes SET state='released'
                      WHERE job_id=? AND attempt=? AND state='pending'""", (job, attempt))


def state(path):
    with transaction(path) as db:
        job = db.execute("SELECT attempt, result FROM jobs WHERE job_id='J7'").fetchone()
        resources = db.execute("""SELECT state FROM sandboxes WHERE job_id='J7'
                                  ORDER BY attempt""")
        return job, [row[0] for row in resources]


def demo(root):
    # 第一条时间线：提交成功。故意丢弃第一次确认，再用一条新连接重放。
    first = root / "lost-ack.sqlite"
    seed(first)
    submit(first, "J7", 1, "v17", "build")
    assert timeout(first, "J7", 1) == "NO_RETRY"
    assert submit(first, "J7", 1, "v17", "build") == "COMMITTED"
    assert submit(first, "J7", 1, "v17", "other") == "CONFLICT"
    assert state(first) == ((1, "build"), ["pending"])
    print("确认丢失", state(first))

    # 第二条时间线：超时先提交，上一轮随后才回来。
    second = root / "late.sqlite"
    seed(second)
    assert timeout(second, "J7", 1) == "RETRY"
    assert timeout(second, "J7", 1) == "NO_RETRY"
    assert submit(second, "J7", 1, "v17", "late") == "STALE"
    assert submit(second, "J7", 2, "v16", "wrong") == "STALE"
    assert state(second) == ((2, None), ["pending", "active"])
    assert submit(second, "J7", 2, "v17", "build") == "COMMITTED"
    assert state(second) == ((2, "build"), ["pending", "pending"])
    print("旧轮迟到", state(second))

    # 第三种故障：一轮清理暂时失败，另一轮仍可独立完成。
    mark_released(second, "J7", 2)
    mark_released(second, "J7", 2)
    assert state(second) == ((2, "build"), ["pending", "released"])
    mark_released(second, "J7", 1)
    assert state(second) == ((2, "build"), ["released", "released"])
    print("清理重试", state(second))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("请使用普通 python3 运行，保留实验断言")
    with tempfile.TemporaryDirectory() as work:
        demo(Path(work))
