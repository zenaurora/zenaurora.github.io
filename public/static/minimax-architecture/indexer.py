# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["torch==2.8.0", "transformers==4.57.3", "numpy==2.3.5"]
# ///
"""在冻结的 SmolLM2 上蒸馏一个小型选块器。与 gqa_trace.py 放在同一目录。
uv run indexer.py。可用 --model 指定本地快照。没有加载任何 MiniMax 权重。
"""
import argparse
import json
import math
from pathlib import Path

import torch
from torch import nn
from torch.nn import functional as F

import gqa_trace as trace

EXAMPLE = '''# Arithmetic utilities. Each function returns a scalar.
def negate(value):
    return -value
def product(left, right):
    return left * right
def difference(left, right):
    return left - right

def add(a, b):
    """Compute the sum of two numbers.

    The result has the same type promotion rules as Python.
    If overflow occurs, the underlying type determines the result.
    """
    return a +'''


def examples(tok):
    """每条取最后 96 个 token。按右操作数分训练/留出集，标签来自教师，名字只用于分析。"""
    prefix = ("import math\n\n"
              "def square(x):\n    return x * x\n\n"
              "def mean(xs):\n    return sum(xs) / len(xs)\n\n"
              "def negative(x):\n    return -x\n\n"
              "def clamp(x, lo, hi):\n    return max(lo, min(x, hi))\n\n"
              "def cube(x):\n    return x ** 3\n\n"
              "def absolute(x):\n    return abs(x)\n\n")
    ops = [("add", "+"), ("multiply", "*"), ("subtract", "-"), ("divide", "/")]
    names = ["c", "d", "e", "f", "g", "h", "i", "j", "k", "m", "n", "p",
             "q", "r", "s", "t", "v", "w", "x", "y"]
    docs = [
        "Combine the inputs and return the result.",
        "Compute a scalar result from two numbers. Both input values must be finite.",
        "Apply the operation to two values and return a number using the default precision.",
        "This function accepts two real numbers and returns a single numerical result.",
        EXAMPLE.split('"""')[1],
        "Both values are assumed to be finite. The caller must check for overflow. "
        "This helper does not convert the inputs to floats or modify the default rounding mode.",
        "Return a single value. The operation uses the type of each argument and is evaluated "
        "in the original order. Both integers and floating point inputs are supported. "
        "This implementation uses the native Python operator and does not check the result for overflow.",
        "Apply a binary arithmetic operation. Both inputs must support the operator. "
        "The return type depends on the type of each argument. In case of invalid input, "
        "the exception is propagated to the caller. The function does not round the result, "
        "log any warnings, or perform any additional validation before returning the value.",
    ]
    rows = []
    for n, name in enumerate(names):
        for d, doc in enumerate(docs):
            fn, op = ops[(n + d) % 4]
            s = f'{prefix}def {fn}(a, {name}):\n    """{doc}"""\n    return a {op}'
            row = trace.ids(tok, s)[0, -96:]
            start = (row == trace.ids(tok, "def")[0, 0]).nonzero().flatten()[-1].item()
            right = trace.ids(tok, " " + name)
            assert right.numel() == 1 and row[start + 5] == right[0, 0]
            assert 16 <= start + 5 < 80, (name, d, start)
            rows.append(row)
    # 第二套留出集改变模板。加入类型、较长的参数名和 doctest，保留 96 个位置。
    for name in ["right", "value", "amount", "factor", "other", "size", "delta", "scale"]:
        for count in range(1, 5):
            doc = "Check the arguments before returning the result."
            for i in range(1, count + 1):
                doc += f"\n    >>> evaluate({i}, 2)\n    {i + 2}"
            s = (f'{prefix}def evaluate(left: float, {name}: float) -> float:\n'
                 f'    """{doc}"""\n    return left +')
            row = trace.ids(tok, s)[0, -96:]
            assert len(row) == 96
            rows.append(row)
    demo = trace.ids(tok, EXAMPLE)[0]
    assert len(demo) == 96 and demo[55].item() == 278
    assert len({tuple(row.tolist()) for row in rows + [demo]}) == 193
    return torch.stack(rows + [demo])


@torch.no_grad()
def collect(lm, sequences):
    """取 L21 注意力后、FFN 前的残差。L23 的 9 个查询头提供教师分布。"""
    xs, attn = [], []
    handle = lm.model.layers[21].post_attention_layernorm.register_forward_pre_hook(
        lambda module, inputs: xs.append(inputs[0].detach().clone()))
    try:
        for batch in sequences.split(6):
            out = lm.model(batch, use_cache=False, output_attentions=True)
            attn.append(out.attentions[23][:, :, -1].clone())
            del out
    finally:
        handle.remove()
    return F.rms_norm(torch.cat(xs), (576,), eps=1e-5), torch.cat(attn)


class Index(nn.Module):
    """3 个查询头共用 1 个键头。取前 16/32 维作部分旋转。"""
    def __init__(self):
        super().__init__()
        self.q = nn.Linear(576, 3 * 32, bias=False)
        self.k = nn.Linear(576, 32, bias=False)
        self.probe = nn.Parameter(torch.zeros(32))

    @staticmethod
    def rotate(x, positions):
        x = F.rms_norm(x, (32,), eps=1e-5)
        phi = positions[:, None] * 100000 ** (-torch.arange(8) / 8)
        a, b, tail = x.split((8, 8, 16), dim=-1)
        return torch.cat([a * phi.cos() - b * phi.sin(),
                          b * phi.cos() + a * phi.sin(), tail], dim=-1)

    def forward(self, x):
        q = self.rotate(self.q(x[:, -1]).reshape(-1, 3, 32), torch.tensor([95]))
        k = self.rotate(self.k(x[:, :80]), torch.arange(80)).reshape(-1, 20, 4, 32)
        w = ((k @ self.probe) / math.sqrt(32)).softmax(-1)
        bar = (w[..., None] * k).sum(-2)
        s = q @ bar.transpose(1, 2) / math.sqrt(32)
        block = s.view(-1, 3, 5, 4).amax((1, 3))
        # 块 0 必选，块 5 只参与主注意力。中间四块选一块。
        middle = block[:, 1:].argmax(1) + 1
        return middle, s, w, block


def distill(attn, s, middle=None, *, per_head_only=False):
    """两条分支在同一组历史窗口上归一。全程排除末尾局部块。"""
    b = len(attn)
    # 先从教师的原始概率中取出选中的位置，逐头重新归一化。
    p = attn[:, :, :80].reshape(b, 9, 20, 4)
    if middle is not None:
        window = torch.arange(20) // 4
        keep = (window == 0) | (window == middle[:, None])
        s = s.transpose(1, 2)[keep].view(b, 8, 3).transpose(1, 2)
        p = p.transpose(1, 2)[keep].view(b, 8, 9, 4).transpose(1, 2)
    p = p / p.sum((2, 3), keepdim=True)
    # 9 个主头分 3 组，先按组平均，再对窗口中的 4 个 token 求和。
    teacher = p.reshape(b, 3, 3, -1, 4).mean(2).sum(-1).detach()
    log_target = teacher.clamp_min(1e-30).log()
    lse = s.logsumexp(-1)
    l_bar = lse.logsumexp(-1) - math.log(3)
    combined = (teacher * (log_target - s + l_bar[:, None, None])).sum(-1).mean()
    individual = (teacher * (log_target - s.log_softmax(-1))).sum(-1).mean()
    penalty = -math.log(3) - lse.log_softmax(-1).mean()
    torch.testing.assert_close(combined, individual + penalty, atol=3e-6, rtol=1e-4)
    return (individual if per_head_only else combined), teacher


@torch.no_grad()
def evaluate(net, x, attn):
    middle, s, _, _ = net(x)
    mass = attn.mean(1).reshape(-1, 6, 16).sum(-1)
    best = 1 + mass[:, 1:5].argmax(-1)
    picked_mass = mass[torch.arange(len(mass)), middle]
    fixed = mass[:, 0] + mass[:, 5]
    return dict(kl=float(distill(attn, s)[0]), matches=int((middle == best).sum()),
                mass=float((fixed + picked_mass).mean()),
                recent=float((fixed + mass[:, 4]).mean()),
                oracle=float((fixed + mass[:, 1:5].max(1).values).mean()),
                optimal_histogram=torch.bincount(best, minlength=5)[1:].tolist(),
                predicted_histogram=torch.bincount(middle, minlength=5)[1:].tolist())


@torch.no_grad()
def compare_masks(lm, demo, teacher):
    """只改变 L23 位置 95 的可见集合，重新运行剩余网络，测 P(空格+b)。"""
    results = {}
    for middle in [None, 1, 2, 3, 4]:
        keep = torch.ones(96, dtype=torch.bool)
        if middle is not None:
            blocks = torch.arange(96) // 16
            keep = (blocks == 0) | (blocks == 5) | (blocks == middle)

        def change_mask(module, args, kwargs):
            mask = kwargs["attention_mask"].clone()
            mask[:, :, -1, ~keep] = -torch.inf
            kwargs["attention_mask"] = mask
            return args, kwargs

        h = lm.model.layers[23].self_attn.register_forward_pre_hook(change_mask, with_kwargs=True)
        try:
            out = lm(demo[None], use_cache=False, output_attentions=True)
        finally:
            h.remove()
        expected = teacher * keep
        expected /= expected.sum(-1, keepdim=True)
        torch.testing.assert_close(out.attentions[23][0, :, -1], expected, atol=1e-4, rtol=1e-4)
        results[str(middle or "dense")] = float(out.logits[0, -1].softmax(-1)[278])
    return results


def run(tok, lm, seed=7):
    lm.requires_grad_(False)
    seq = examples(tok)
    x, attn = collect(lm, seq)
    assert not x.requires_grad and not attn.requires_grad
    torch.manual_seed(seed)
    net = Index()
    opt = torch.optim.AdamW(net.parameters(), lr=0.001, weight_decay=0.01)
    logs = []
    for step in range(241):
        if step in (0, 10, 40, 80, 160, 200, 240):
            row = dict(step=step, same=evaluate(net, x[128:160], attn[128:160]),
                       shift=evaluate(net, x[160:192], attn[160:192]))
            print(row, flush=True)
            logs.append(row)
        if step == 240:
            break
        middle, s, _, _ = net(x[:128])
        loss, _ = distill(attn[:128], s, None if step < 160 else middle)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0)
        opt.step()
    assert all(p.grad is None for p in lm.parameters())
    with torch.no_grad():
        # 找出首个不同索引头偏好不同候选块的留出样本，供诊断偏置。
        _, hold, _, _ = net(x[128:192])
        peaks = hold.view(-1, 3, 5, 4).amax(-1)[:, :, 1:]
        winners = peaks.argmax(-1)
        disagree = (winners != winners[:, :1]).any(-1).nonzero().flatten()
        diagnostic = None
        if len(disagree):
            case = int(disagree[0])
            diagnostic = dict(row=128 + case, text=tok.decode(seq[128 + case]),
                              scores=hold[case].tolist())
        middle, s, w, block = net(x[-1:])
        _, p = distill(attn[-1:], s)
        _, p_sparse = distill(attn[-1:], s, middle)
        mass = attn[-1].view(9, 6, 16).sum(-1)
        return dict(seed=seed, logs=logs, prompt=EXAMPLE, tokens=[tok.decode(i) for i in seq[-1]],
                    selected=int(middle[0]), score=s[0].tolist(), pool=w[0].tolist(),
                    block=block[0].tolist(), teacher=p[0].tolist(), weights=attn[-1].tolist(),
                    selected_teacher=p_sparse[0].tolist(), diagnostic=diagnostic,
                    next_b=compare_masks(lm, seq[-1], attn[-1]),
                    mass=mass.tolist(), mean=mass.mean(0).tolist(),
                    parameters=sum(p.numel() for p in net.parameters()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model")
    parser.add_argument("--out", default="indexer.json")
    parser.add_argument("--seed", type=int, default=7)
    args = parser.parse_args()
    data = run(*trace.load(args.model), args.seed)
    Path(args.out).write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    print("独立示例入选块", [0, data["selected"], 5])
    print("教师的注意力质量", data["mean"])
