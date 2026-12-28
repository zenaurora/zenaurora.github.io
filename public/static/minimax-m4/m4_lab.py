"""MiniMax M4 阅读练习。用 python3 m4_lab.py 运行，Python 3.8+，无外部依赖。

数字除 KV 布局和附录 C 迭代系数外均为教学示例。没有下载或调用模型。
系数摘自 MiniMax 的技术报告 https://arxiv.org/abs/2612.11484v1
© 2026 MiniMax，表 3 重排为 Python 元组，许可 CC BY 4.0。
https://creativecommons.org/licenses/by/4.0/
"""
from math import exp, isclose, log


def attention(scores, values):
    """一个头，V 只留一维，输入为已经缩放并屏蔽未来位置的分数。"""
    if not scores or len(scores) != len(values):
        raise ValueError("每个可见位置需要一个分数和一个值")
    peak = max(scores)
    weights = [exp(score - peak) for score in scores]  # 平移防止指数溢出
    return sum(w * v for w, v in zip(weights, values)) / sum(weights)


def blocks(budget=4, promote=False, cached=(0, 3, 7)):
    """首块和当前块占两个名额。返回入选编号、未命中编号和待读 KiB。"""
    if not 2 <= budget <= 8:
        raise ValueError("练习预算须为 2 到 8 块")
    scores = {1: 24, 2: 92 if promote else 65, 3: 89, 4: 12, 5: 77, 6: 41}
    ranked = sorted(scores, key=scores.get, reverse=True)
    selected = sorted([0, 7] + ranked[:budget - 2])
    missing = [i for i in selected if i not in cached]
    return selected, missing, len(missing) * (16 * 256 // 1024)


def experts(c_bias=20):
    """式 9 的缩小版。输入偏置以百分之一计，20 表示加 0.20。"""
    raw = dict(A=80, B=70, C=60, D=20)
    adjusted = raw.copy()
    adjusted["C"] += c_bias
    picked = sorted(raw, key=lambda k: (-adjusted[k], k))[:2]
    total = sum(raw[k] for k in picked)
    return {name: raw[name] / total for name in picked}


def by_loop(ids):
    seen, result = set(), []
    for i in ids:
        if i not in seen:
            result.append(i)
            seen.add(i)
    return result


def by_dict(ids):
    return list(dict.fromkeys(ids))


def by_sorting(ids):
    return sorted(set(ids))


def only_adjacent(ids):
    return [x for k, x in enumerate(ids) if k == 0 or x != ids[k - 1]]


CASES = (
    ([1, 2, 2], [1, 2]),
    ([3, 1, 3, 2], [3, 1, 2]),
    ([], []),
    ([2, 2, 2], [2]),
    ([-1, 0, -1], [-1, 0]),
)


def verify(fn, cases=CASES):
    """对照结果，并保证提交的函数没有原地改掉传入的列表。"""
    for original, expected in cases:
        given = original.copy()
        answer = fn(given)
        if answer != expected or given != original:
            return False
    return True


def rewards(rule="full", price=0.02):
    """模拟式 29 和 30。基准取本小组的最小值。"""
    if rule not in ("weak", "full", "style"):
        raise ValueError("rule 请选择 weak、full 或 style")
    runs = [(by_loop, 2600, 8), (by_dict, 3200, 3), (by_sorting, 1600, 2)]
    scores = []
    for fn, tokens, turns in runs:
        passed = verify(fn, CASES[:1 if rule == "weak" else 2])
        if rule == "style" and fn is not by_loop:  # 故意加入与题意无关的写法限制
            passed = False
        cost = 0.1 * max(0, tokens - 1600) / 1000 + price * max(0, turns - 2)
        scores.append(round(float(passed) - min(0.30, cost), 2))
    return scores


def sigmoid(z):
    return 1 / (1 + exp(-z))


def signal(p, q):
    """学生选 A 概率 p，教师选 A 概率 q，选 B 为各自的补集。"""
    if not 0 < p < 1 or not 0 < q < 1:
        raise ValueError("两个概率都需在 0 和 1 之间，不含端点")

    def clipped(x):
        return max(-1, min(x, 1))

    a = clipped(log(q / p))
    b = clipped(log((1 - q) / (1 - p)))
    # 按学生采样的两种可能加权。优势作为常数，不对它再求导。
    dz = p * a * (1 - p) + (1 - p) * b * (-p)
    return a, b, dz


def train(p=0.2, q=0.5, steps=10):
    """单上下文，学生只有一个可学习参数 z。每步重新计算两项期望。"""
    signal(p, q)
    z = log(p / (1 - p))
    history = [p]
    for _ in range(steps):
        _, _, dz = signal(history[-1], q)
        z += dz  # 学习率 1，最大化期望的策略目标
        history.append(sigmoid(z))
    return history


def finite_difference(p, q):
    """以数值差分检查停止梯度的效果。固定旧采样分布和两个优势。"""
    a, b, _ = signal(p, q)
    z = log(p / (1 - p))

    def objective(current_z):
        current = sigmoid(current_z)
        return p * a * log(current) + (1 - p) * b * log(1 - current)

    h = 1e-5
    return (objective(z + h) - objective(z - h)) / (2 * h)


COEFFICIENTS = (
    (4.732508849, -12.335020239, 8.796253262),
    (4.471004450, -7.504230597, 3.612792015),
    (3.545602705, -4.209203492, 1.447531864),
    (3.640357367, -4.583299393, 1.733817117),
    (3.640357367, -4.583299393, 1.733817117),
    (3.640357367, -4.583299393, 1.733817117),
    (3.640357367, -4.583299393, 1.733817117),
    (3.087466682, -3.887196433, 1.470488208),
    (2.379997469, -2.344821481, 0.926746169),
    (2.000000000, -1.500000000, 0.500000000),
)


def muon(x):
    """附录 C，式 37 在单个归一化奇异值上的多项式。"""
    if not 0 <= x < 1:
        raise ValueError("初始值需要在 [0, 1) 内")
    path = [x]
    for a, b, c in COEFFICIENTS:
        x = a * x + b * x ** 3 + c * x ** 5
        path.append(x)
    return path


def main():
    scores, values = [log(6), log(3), 0], [10, 4, 0]
    full = attention(scores, values)
    missed = attention(scores[1:], values[1:])
    print(f"注意力　全部可见 {full:.1f}，漏掉第一项 {missed:.1f}")
    assert isclose(full, 7.2) and isclose(missed, 3)

    for budget in (4, 5):
        picked, missing, kib = blocks(budget)
        print(f"预算 {budget} 块　入选 {picked}，缺 {missing}，读盘 {kib} KiB")
    assert blocks() == ([0, 3, 5, 7], [5], 4)
    assert blocks(5)[-1] == 8 and 2 in blocks(promote=True)[0]
    assert blocks(cached=range(8))[-1] == 0

    print("路由　" + "，".join(f"{k} 占 {v:.1%}" for k, v in experts().items()))
    assert set(experts(10)) == {"A", "B"}
    assert isclose(experts()["C"], 3 / 7)
    assert verify(by_loop) and verify(by_dict)
    assert not verify(by_sorting) and not verify(only_adjacent)
    assert verify(by_sorting, CASES[:1])
    for rule in ("weak", "full", "style"):
        print(f"判卷 {rule:5}　A、B、C 分数为 {rewards(rule)}")
    assert rewards() == [0.78, 0.82, 0.0]
    assert rewards(price=0) == [0.90, 0.84, 0.0]

    history = train()
    print("蒸馏　" + "，".join(f"第 {k} 步 {history[k]:.4%}" for k in (0, 1, 10)))
    for p, q in [(0.2, 0.5), (0.2, 0.2), (0.2, 0.95), (0.5, 0.05)]:
        assert isclose(signal(p, q)[2], finite_difference(p, q), abs_tol=1e-8)
    assert isclose(history[1], 0.2378528824) and isclose(history[-1], 0.4716861015)
    for x in (0.1, 1e-5, 1e-6, 0):
        print(f"Muon　初始 {x:g}，第十步 {muon(x)[-1]:.7f}")
    assert isclose(muon(1e-5)[-1], 0.996883, abs_tol=1e-6)
    assert isclose(muon(1e-6)[-1], 0.1919191, abs_tol=1e-6)
    print("示例数值与数值梯度检查通过。")


if __name__ == "__main__":
    main()
