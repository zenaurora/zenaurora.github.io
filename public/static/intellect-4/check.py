"""Python 3.9+ standard library. Put table6.csv next to this file."""
import csv
from itertools import permutations
from math import exp, isclose, log
from pathlib import Path
from statistics import mean


def failed(rows):
    latest = {}
    for rid, attempt, status in rows:
        if rid not in latest or attempt > latest[rid][0]:
            latest[rid] = (attempt, status)
    return sum(status == "ERR" for _, status in latest.values())


def last_seen(rows):
    return sum(v == "ERR" for v in {r: s for r, _, s in rows}.values())


def logs():
    rows = [("r7", 2, "OK"), ("r7", 1, "ERR"), ("r8", 1, "ERR")]
    for f in (last_seen, failed):
        results = [f(order) for order in permutations(rows)]
        print(f.__name__, results)
        if f == last_seen:
            assert results == [2, 2, 1, 1, 2, 1]
        else:
            assert set(results) == {1}
    full = rows + [(f"r{i}", 1, "OK") for i in range(1000, 2000)]
    assert failed(full) == 1
    full[-1] = ("r1999", 1, "ERR")
    assert failed(full) == failed(reversed(full)) == 2
    assert failed([("r7", 10, "OK"), ("r7", 2, "ERR")]) == 0
    assert failed([("r7", 1, "OK"), ("r7", 2, "ERR")]) == 1


def scores():
    with Path(__file__).with_name("table6.csv").open(encoding="utf-8") as f:
        header, *records = csv.reader(f)
    table = {}
    for name, kind, unit, *cells in records:
        values = list(map(float, cells))
        scale = {"%": 1, "log-skill": 100 / max(values), "Brier Skill": 100}[unit]
        table[name] = [v * scale for v in values]
    assert len(table) == 14
    print(header[3:])
    for group in ("all", "code", "work"):
        subset = [table[name] for name, kind, *_ in records if group in (kind, "all")]
        print(group, len(subset), [round(mean(col), 4) for col in zip(*subset)])
    print("ahead of DeepSeek", sum(r[-1] > r[1] for r in table.values()))
    print("highest incl. ties", sum(r[-1] == max(r) for r in table.values()))
    print("strictly highest", sum(r[-1] > max(r[:-1]) for r in table.values()))
    for drop in table:
        rows = [v for k, v in table.items() if k != drop]
        i4, small = (mean(r[j] for r in rows) for j in (-1, 2))
        if i4 < small:
            print("reversal without", drop, round(i4, 4), round(small, 4))


def centering(q, p):
    """d/dz_2 of the ascent objective. Tokens in order: 1, 0, 2. Advantage +1."""
    assert isclose(sum(q), 1) and isclose(sum(p), 1)
    ratio = [x / y for x, y in zip(p, q)]
    keep = [0.2 <= r <= 5 for r in ratio]
    score = [float(i == 2) - p[2] for i in range(3)]
    raw = [r * s * m for r, s, m in zip(ratio, score, keep)]
    bias = sum(w * g for w, g in zip(q, raw))
    corrected = [g - bias for g in raw]
    print("ratios", ratio, "kept", keep)
    print("before", raw, "mean", round(bias, 7), "after", corrected)
    assert abs(sum(w * g for w, g in zip(q, corrected))) < 1e-12

    # Stop-gradient weights and the mask are computed ONCE at the base point.
    weights = [m * x for m, x in zip(keep, p)]

    def objective(i, h):
        v = [p[0], p[1], p[2] * exp(h)]
        prob = [x / sum(v) for x in v]
        center = sum(w * log(x) for w, x in zip(weights, prob))
        return keep[i] * prob[i] / q[i] - center

    h = 1e-5
    for i in range(3):
        fd = (objective(i, h) - objective(i, -h)) / (2 * h)
        assert abs(fd - corrected[i]) < 1e-9
    return corrected


if __name__ == "__main__":
    logs()
    scores()
    q = (0.5, 0.4, 0.1)
    p = (0.4, 0.59, 0.01)
    assert isclose(centering(q, p)[0], 0.0019)
    assert isclose(centering((0.5, 0.46, 0.04), p)[0], -0.008)
    print("Finite differences OK")
