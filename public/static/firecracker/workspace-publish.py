"""Firecracker 番外篇。只模拟发布元数据，不启动虚机，也不写真实图片。

python3 workspace-publish.py
每种情形用一个临时 SQLite 数据库。c7 指代已经持久化的、不可变的候选。
主分支独占一个名字 main。每次移动指针都让 generation 加一，永不随指针回退。
"""
from contextlib import closing
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory


def seed(path):
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("""
            CREATE TABLE branch (
                name TEXT PRIMARY KEY, head TEXT NOT NULL, generation INTEGER NOT NULL
            );
            CREATE TABLE job (id TEXT PRIMARY KEY, attempt INTEGER NOT NULL);
            CREATE TABLE candidate (
                id TEXT PRIMARY KEY, job_id TEXT, attempt INTEGER, branch TEXT,
                base TEXT, base_generation INTEGER, target TEXT
            );
            CREATE TABLE receipt (candidate_id TEXT PRIMARY KEY, target TEXT NOT NULL);

            INSERT INTO branch VALUES ('main', 'v17', 41);
            INSERT INTO job VALUES ('J7', 1);
            INSERT INTO candidate VALUES ('c7', 'J7', 1, 'main', 'v17', 41, 'v19');
        """)


def move(path, head):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("""UPDATE branch SET head=?, generation=generation+1
                      WHERE name='main'""", (head,))


def publish(path, candidate_id):
    # 示例只接受已登记的候选编号。输入版本、目标和轮次来自宿主的记录。
    with closing(sqlite3.connect(path, isolation_level=None)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute(
            "SELECT target FROM receipt WHERE candidate_id=?", (candidate_id,)
        ).fetchone()
        if previous:
            return "REPLAY", previous[0]

        row = db.execute("""
            SELECT c.branch, c.base, c.base_generation, c.target
            FROM candidate c JOIN job j ON c.job_id=j.id AND c.attempt=j.attempt
            WHERE c.id=?
        """, (candidate_id,)).fetchone()
        if row is None:
            return "STALE", None

        branch, base, generation, target = row
        updated = db.execute("""
            UPDATE branch SET head=?, generation=generation+1
            WHERE name=? AND head=? AND generation=?
        """, (target, branch, base, generation)).rowcount
        if not updated:
            return "CONFLICT", None

        db.execute("INSERT INTO receipt VALUES (?, ?)", (candidate_id, target))
        # 退出 with 时提交。若提交抛错，调用者不会收到 PUBLISHED。
        return "PUBLISHED", target


def state(path):
    with closing(sqlite3.connect(path)) as db:
        return db.execute("SELECT head, generation FROM branch WHERE name='main'").fetchone()


def demo(root):
    cases = [
        ("无人修改", [], "PUBLISHED", ("v19", 42)),
        ("删掉台灯", ["v18"], "CONFLICT", ("v18", 42)),
        ("拨回旧版", ["v18", "v17"], "CONFLICT", ("v17", 43)),
        ("只改说明", ["v18-doc"], "CONFLICT", ("v18-doc", 42)),
    ]
    for n, (event, changes, expected, pointer) in enumerate(cases):
        path = root / f"{n}.sqlite"
        seed(path)
        for head in changes:
            move(path, head)
        status, _ = publish(path, "c7")
        assert status == expected and state(path) == pointer
        print(event, status, *state(path))

    # 第一次回信丢了。即使用户随后已把主分支移到 v20，也只重放原回执。
    first = root / "0.sqlite"
    move(first, "v20")
    status, original = publish(first, "c7")
    assert (status, original) == ("REPLAY", "v19") and state(first) == ("v20", 43)
    print("回信丢失", status, original, "当前主分支", *state(first))

    stale = root / "stale.sqlite"
    seed(stale)
    with closing(sqlite3.connect(stale)) as db, db:
        db.execute("UPDATE job SET attempt=2 WHERE id='J7'")
    status, _ = publish(stale, "c7")
    assert status == "STALE" and state(stale) == ("v17", 41)
    print("轮次已换", status, *state(stale))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("请使用普通 python3 运行，以保留实验断言")
    with TemporaryDirectory() as tmp:
        demo(Path(tmp))
