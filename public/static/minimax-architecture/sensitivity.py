# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["torch==2.8.0", "transformers==4.57.3", "numpy==2.3.5"]
# ///
"""用第四篇的训练样本与留出集，测缩小版索引器的量化敏感性和早退出候选的分布重合。
24/27/29 层的输出仅用作实验提议分布。量化器是教学实现，两项均非 M4 复现。
"""
import argparse
import json
import math
from pathlib import Path

import torch
import gqa_trace as trace
import indexer as lab


def roundtrip(x, size=16):
    """符号位、2 指数位、1 尾数位的有限值。量化单位为每 16 个通道，scale 用 FP32。"""
    levels = torch.tensor([0., .5, 1., 1.5, 2., 3., 4., 6.])
    t = x.reshape(-1, size)
    scale = t.abs().amax(-1, keepdim=True).clamp_min(1e-12) / 6
    nearest = (t.abs()[:, :, None] / scale[:, :, None] - levels).abs().argmin(-1)
    return (t.sign() * levels[nearest] * scale).reshape_as(x)


@torch.no_grad()
def quant(net, x, attn):
    # 使用第四篇压缩索引器的完整查询/键和探针，先聚合，再近似四位写回与读取。
    q = net.rotate(net.q(x[:, -1]).reshape(-1, 3, 32), torch.tensor([95]))
    k = net.rotate(net.k(x[:, :80]), torch.arange(80)).reshape(-1, 20, 4, 32)
    w = ((k @ net.probe) / math.sqrt(32)).softmax(-1)
    bar = (w[..., None] * k).sum(-2)

    def score(a, b):
        s = a @ b.transpose(-1, -2) / math.sqrt(32)
        return s.reshape(-1, 3, 5, 4).amax((1, 3))[:, 1:]

    orig = score(q, bar)
    torch.testing.assert_close(orig, net(x)[3][:, 1:])
    low = score(roundtrip(q), roundtrip(bar))
    delta = (orig - low).abs().amax(-1)
    margin = orig.topk(2).values
    gap = margin[:, 0] - margin[:, 1]
    flip = orig.argmax(-1) != low.argmax(-1)
    assert not (flip & (gap > 2*delta)).any()
    best = attn.mean(1).reshape(-1, 6, 16).sum(-1)[:, 1:5].argmax(-1)
    return [dict(gap=float(gap[i]), error=float(delta[i]), switched=bool(flip[i]),
                 oracle=int(best[i]+1), fp32=orig[i].tolist(), rounded=low[i].tolist())
            for i in range(len(x))]


@torch.no_grad()
def overlap(lm, rows):
    records = []
    for batch in rows.split(5):
        o = lm.model(batch, use_cache=False, output_hidden_states=True)
        p = lm.lm_head(o.last_hidden_state[:, -1]).double().softmax(-1)
        values = {}
        for n in (24, 27, 29):
            q = lm.lm_head(lm.model.norm(o.hidden_states[n][:, -1])).double().softmax(-1)
            values[n] = (torch.minimum(p, q).sum(-1), q.argmax(-1) == p.argmax(-1))
        for i in range(len(batch)):
            records.append({n:dict(accepted=float(y[i]), same_top1=bool(z[i])) for n, (y,z) in values.items()})
    return records


def run(tok, lm):
    lm.requires_grad_(False)
    seq = lab.examples(tok)
    x, attn = lab.collect(lm, seq)
    out = dict(overlap=overlap(lm, seq[128:192]), quant=[])
    for seed in (7, 13, 29, 43, 59, 71, 83, 97):
        torch.manual_seed(seed)
        net = lab.Index()
        opt = torch.optim.AdamW(net.parameters(), lr=.001, weight_decay=.01)
        for step in range(240):
            middle, s, _, _ = net(x[:128])
            loss, _ = lab.distill(attn[:128], s, None if step < 160 else middle)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 1.)
            opt.step()
        out["quant"].append(dict(seed=seed, cases=quant(net, x[128:192], attn[128:192])))
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model")
    parser.add_argument("--out", default="sensitivity.json")
    args = parser.parse_args()
    data = run(*trace.load(args.model))
    Path(args.out).write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    for run in data["quant"]:
        print(run["seed"], sum(x["switched"] for x in run["cases"]))

