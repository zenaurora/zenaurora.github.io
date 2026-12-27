"""GRPO 手算核对与单步训练实验。运行前安装 PyTorch。

配套文章 /blog/grpo/implementation/
"""

import math
import torch

mask = torch.tensor([
    [1, 1, 0, 0, 0],
    [1, 1, 0, 0, 0],
    [1, 1, 1, 1, 0],
    [1, 1, 1, 1, 0],
], dtype=torch.bool)
old = torch.full((4, 5), -2.0, dtype=torch.float64)
rewards = old.new_tensor([1, 0, 0, 0])

assert mask.sum(dim=1).tolist() == [2, 2, 4, 4]
assert mask.sum().item() == 12


def policy_loss(logp, old_logp, mask, rewards, method, C=4):
    G = logp.shape[0]
    lengths = mask.sum(dim=1)
    assert (lengths > 0).all() and C > 0
    delta = logp - old_logp.detach()
    delta = delta.masked_fill(~mask, 0)

    r = rewards.detach()
    adv = r - r.mean()
    if method != "dr_grpo":
        std = r.std(correction=0).clamp_min(1e-8)
        adv = adv / std

    def clipped(ratio, a, low, high):
        return torch.minimum(ratio * a, ratio.clamp(low, high) * a)

    if method == "gspo":
        seq_ratio = (delta.sum(dim=1) / lengths).exp()
        return -clipped(seq_ratio, adv, 0.9997, 1.0004).mean()

    upper = 1.28 if method == "dapo" else 1.2
    terms = clipped(delta.exp(), adv[:, None], 0.8, upper)
    sums = terms.masked_fill(~mask, 0).sum(dim=1)
    if method == "grpo":
        return -(sums / lengths).mean()
    if method == "dr_grpo":
        return -sums.sum() / (G * C)
    if method == "dapo":
        return -sums.sum() / lengths.sum()
    raise ValueError(method)


def check(method, values, scores=rewards):
    logp = values.detach().clone().requires_grad_()
    loss = policy_loss(logp, old, mask, scores, method)
    grad, = torch.autograd.grad(loss, logp)
    return loss.item(), grad


expected = {
    "grpo": -math.sqrt(3) / 8,
    "dr_grpo": -3 / 64,
    "dapo": -math.sqrt(3) / 12,
    "gspo": -math.sqrt(3) / 8,
}

for method, target in expected.items():
    loss, grad = check(method, old)
    assert math.isclose(grad[0, 0].item(), target, rel_tol=1e-6)
    if method in ("grpo", "gspo"):
        assert abs(loss) < 1e-6

    # 改动所有占位符，损失和梯度都应保持原样
    assert (grad[~mask] == 0).all()
    same, other = check(method, old.masked_fill(~mask, -100.0))
    assert same == loss and torch.equal(other, grad)

    # 大家同分，只有策略项时没有更新信号
    for scores in (torch.ones_like(rewards), torch.zeros_like(rewards)):
        zero, flat = check(method, old, scores)
        assert zero == 0 and (flat == 0).all()

    # 让所有位置的比率一起升到 1.5，或一起降到 0.5
    _, up = check(method, old + math.log(1.5))
    _, down = check(method, old + math.log(0.5))
    assert up[0, 0] == 0 and up[1, 0] > 0
    assert down[0, 0] < 0 and down[1, 0] == 0
    print(f"{method:8s}  loss={loss: .6f}  grad={grad[0, 0]: .6f}")

# 只改甲的两个位置，比率一升一降
mixed = old.clone()
mixed[0, :2] += old.new_tensor([1.25, 0.8]).log()
assert check("grpo", mixed)[1][0, 0] == 0
assert check("dapo", mixed)[1][0, 0] < 0
assert check("gspo", mixed)[1][0, 0] < 0


def take_one_step(lr):
    logits = torch.zeros(2, dtype=torch.float64, requires_grad=True)
    old_pair = logits.detach().log_softmax(dim=0)[:, None]
    pair_mask = torch.ones((2, 1), dtype=torch.bool)
    scores = logits.new_tensor([1, 0])

    def evaluate(z):
        logp = z.log_softmax(dim=0)[:, None]
        return policy_loss(logp, old_pair, pair_mask, scores, "grpo")

    loss = evaluate(logits)
    grad, = torch.autograd.grad(loss, logits)
    assert loss.item() == 0
    assert torch.allclose(grad, logits.new_tensor([-0.5, 0.5]))

    # 改动参数一次，保留原来采样时的概率记录
    updated = (logits - lr * grad).detach().requires_grad_()
    p = updated.softmax(dim=0)[0].item()
    next_grad, = torch.autograd.grad(evaluate(updated), updated)
    print(f"lr={lr}  p={p:.6f}  next_grad={next_grad[0]:.6f}")
    return p, next_grad


small_p, small_grad = take_one_step(0.2)
large_p, large_grad = take_one_step(0.6)
assert 0.5 < small_p < 0.6 and small_grad[0] < 0
assert large_p > 0.6 and (large_grad == 0).all()


def positive_grad(before, after, method):
    old_p = torch.tensor([before, 1 - before], dtype=torch.float64)
    new_p = torch.tensor([after, 1 - after], dtype=torch.float64)
    old_logp = old_p.log()[:, None]
    logp = new_p.log()[:, None].requires_grad_()
    keep = torch.ones((2, 1), dtype=torch.bool)
    scores = logp.new_tensor([1, 0])
    loss = policy_loss(logp, old_logp, keep, scores, method)
    grad, = torch.autograd.grad(loss, logp)
    return grad[0, 0].item()


cases = [
    (0.80, 0.81,   -0.50625, -0.50625),
    (0.01, 0.02,    0.0,      0.0),
    (0.01, 0.0125,  0.0,     -0.625),
    (0.90, 0.999,  -0.555,   -0.555),
]
for before, after, target_grpo, target_dapo in cases:
    g = positive_grad(before, after, "grpo")
    d = positive_grad(before, after, "dapo")
    assert math.isclose(g, target_grpo, abs_tol=1e-9)
    assert math.isclose(d, target_dapo, abs_tol=1e-9)
    print(f"{before} -> {after}  GRPO {g:.5f}  DAPO {d:.5f}")
