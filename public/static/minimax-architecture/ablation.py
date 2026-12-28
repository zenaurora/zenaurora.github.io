# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["torch==2.8.0", "transformers==4.57.3", "numpy==2.3.5"]
# ///
"""单独改变蒸馏的归一化，观察头间偏移、选块和注意力覆盖。需同目录的 indexer.py、gqa_trace.py。"""
import argparse
import json
from pathlib import Path

import torch
import gqa_trace as trace
import indexer as lab


def verify_kl():
    # 三种表达式的取值和反向梯度必须相等。
    torch.manual_seed(2026)
    attn = torch.randn(5, 9, 96, dtype=torch.float64).softmax(-1)
    s = torch.randn(5, 3, 20, dtype=torch.float64, requires_grad=True)
    loss, p = lab.distill(attn, s)
    target = (p / 3).flatten(1)
    joint = (target * (target.log() - s.flatten(1).log_softmax(-1))).sum(1).mean()
    individual = (p * (p.log() - s.log_softmax(-1))).sum(-1).mean()
    head = -torch.log(s.logsumexp(-1).softmax(-1) * 3).mean()
    grads = []
    for candidate in (loss, joint, individual + head):
        torch.testing.assert_close(loss, candidate, atol=1e-12, rtol=1e-12)
        grads.append(torch.autograd.grad(candidate, s)[0])
    expected = (s.flatten(1).softmax(-1).view_as(s) - p / 3) / len(s)
    for grad in grads:
        torch.testing.assert_close(grad, expected, atol=1e-12, rtol=1e-12)


@torch.no_grad()
def metrics(net, x, attn):
    middle, s, _, _ = net(x)
    normalized = s - s.logsumexp(-1, keepdim=True)
    normalized_best = 1 + normalized.reshape(-1, 3, 5, 4).amax((1, 3))[:, 1:].argmax(-1)
    l = s.logsumexp(-1)
    m = lab.evaluate(net, x, attn)
    return dict(matched=m['matches'], mass=m['mass'], mean_lse_range=float((l.amax(-1)-l.amin(-1)).mean()),
                flips=int((middle != normalized_best).sum()), all_windows_kl=m['kl'])


def compare(tok, lm):
    verify_kl()
    lm.requires_grad_(False)
    seq = lab.examples(tok)
    x, attn = lab.collect(lm, seq)
    runs = []
    for seed in (7, 13, 29, 43, 59, 71, 83, 97):
        for per_head in (True, False):
            torch.manual_seed(seed)
            net = lab.Index()
            opt = torch.optim.AdamW(net.parameters(), lr=0.001, weight_decay=0.01)
            for step in range(240):
                middle, s, _, _ = net(x[:128])
                obj, _ = lab.distill(attn[:128], s, None if step < 160 else middle,
                                     per_head_only=per_head)
                opt.zero_grad(set_to_none=True)
                obj.backward()
                torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0)
                opt.step()
            row = dict(seed=seed, loss="per_head" if per_head else "joint",
                       same=metrics(net, x[128:160], attn[128:160]),
                       shift=metrics(net, x[160:192], attn[160:192]))
            runs.append(row)
            print(row, flush=True)
    return runs


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model")
    parser.add_argument("--out", default="ablation.json")
    args = parser.parse_args()
    runs = compare(*trace.load(args.model))
    Path(args.out).write_text(json.dumps(runs, indent=2, allow_nan=False), encoding="utf-8")
