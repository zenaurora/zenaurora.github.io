# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["torch==2.8.0", "transformers==4.57.3", "numpy==2.3.5"]
# ///
"""真实 LLM 的在线 softmax、梯度奇异值与单步推测采样。另含 MSA2 的 BF16 例子。
这些局部数值诊断不训练主干，也不写回权重。需要同目录的 gqa_trace.py。
"""
import argparse
import json
import math
from pathlib import Path

import torch
import torch.nn.functional as F
import gqa_trace as trace

# MiniMax-M4, https://arxiv.org/abs/2612.11484v1, Appendix C, Table 3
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


def streaming(q, k, v, widths=(4, 4, 3)):
    """第 23 层的查询头 0，共用 KV 组 0，在 11 个位置上分三次读。"""
    q = q[0, -1].double()
    k, v = k[0].double(), v[0].double()
    s = (k @ q) / math.sqrt(len(q))
    ref = s.softmax(0) @ v
    partial, m, den, acc = [], -math.inf, 0., torch.zeros_like(q)
    wrong = torch.zeros_like(q)
    for sb, vb in zip(s.split(widths), v.split(widths)):
        m2 = max(m, float(sb.max()))
        rescale = math.exp(m - m2)
        e = (sb - m2).exp()
        acc = acc * rescale + e @ vb
        den = den * rescale + float(e.sum())
        m = m2
        partial.append(dict(max=m, denom=den, out0=float(acc[0]/den),
                            local0=float(sb.softmax(0) @ vb[:, 0])))
        wrong += (sb.softmax(0) @ vb) / len(widths)
    torch.testing.assert_close(acc / den, ref, rtol=1e-11, atol=1e-11)
    return dict(blocks=partial, correct=float(ref[0]), local_mean=float(wrong[0]),
                err=float((acc/den-ref).abs().max()))


def bf16():
    angle = 2.524
    c, s = math.cos(angle), math.sin(angle)
    r = torch.tensor([[c, -s], [s, c]], dtype=torch.float64)
    x = torch.tensor([.00197, 1544.], dtype=torch.float64)
    y = r @ x
    z = y.bfloat16().double()
    return dict(rotated=y.tolist(), stored=z.tolist(), recovered=(r.T @ z).tolist())


def ns(grad):
    # PyTorch Linear 的权重形状为 [out, in]。对最后两根轴独立操作。
    x = grad / grad.norm(dim=(-2, -1), keepdim=True)
    sv = torch.linalg.svdvals(x)
    snapshots = {}
    for i, (a, b, c) in enumerate(COEFFICIENTS, 1):
        gram = x @ x.mT
        x = a*x + ((b*gram + c*(gram @ gram)) @ x)
        sv = a*sv + b*sv**3 + c*sv**5
        if i in (1, 3, 5, 8, 10):
            snapshots[i] = sv.flatten()[:12].tolist()
    measured = torch.linalg.svdvals(x)
    torch.testing.assert_close(measured, sv.abs().sort(descending=True).values, rtol=1e-6, atol=3e-8)
    update = 0.2 * math.sqrt(max(grad.shape[-2:])) * x
    return update, dict(rms=float(update.square().mean().sqrt()),
                        singular_path=snapshots,
                        rms_by_group=update.square().mean((-1, -2)).sqrt().flatten().tolist())


def muon(lm, out):
    w = lm.model.layers[23].self_attn.q_proj.weight
    loss = -out.logits[0, -1].log_softmax(-1)[278]
    grad, = torch.autograd.grad(loss, w)
    g = grad.double()
    sv = torch.linalg.svdvals(g / g.norm())
    all_heads, whole = ns(g)
    by_heads, split = ns(g.view(9, 64, 576))
    return dict(shape=list(grad.shape), loss=float(loss.detach()),
                grad_rms=float(g.square().mean().sqrt()),
                grad_sv=sv[:15].tolist(), whole=whole, split=split,
                cosine=float(F.cosine_similarity(all_heads.flatten(), by_heads.flatten(), dim=0)),
                direct=F.cosine_similarity(g.flatten(), all_heads.flatten(), dim=0).item())


@torch.no_grad()
def proposal(tok, lm, out, n):
    # hidden_states[n] 是经过前 n 层后的残差，n < 30。
    p = out.logits[0, -1].double().softmax(-1)
    early = out.hidden_states[n][0, -1]
    z = lm.lm_head(lm.model.norm(early))
    q = z.double().softmax(-1)
    kept = torch.minimum(p, q)
    accepted = float(kept.sum())
    positive = (p-q).clamp_min(0)
    recovery = positive / positive.sum()
    corrected = kept + (1-accepted) * recovery
    torch.testing.assert_close(corrected, p, atol=1e-12, rtol=1e-10)
    ids = sorted(set(q.topk(5).indices.tolist() + p.topk(5).indices.tolist()
                     + recovery.topk(3).indices.tolist() + [278]), key=lambda i: -float(p[i]+q[i]))
    rows = [dict(token=tok.decode([i]), id=i, p=float(p[i]), q=float(q[i]), retained=float(kept[i]),
                 recovery=float(recovery[i]), corrected=float(corrected[i])) for i in ids]
    return dict(layers=n, accepted=accepted, target_probs=rows,
                max_error=float((corrected-p).abs().max()))


def run(tok, lm):
    lm.requires_grad_(False)
    lm.model.layers[23].self_attn.q_proj.weight.requires_grad_(True)
    ids = trace.ids(tok, trace.PROMPT)
    assert trace.ids(tok, " b").item() == 278
    out = lm(ids, use_cache=False, output_hidden_states=True)
    with torch.no_grad():
        hidden = out.hidden_states[23][0]
        pos = torch.arange(len(hidden))[None]
        cs = tuple(t[0] for t in lm.model.rotary_emb(hidden[None], pos))
        tensors = trace.qkv(lm.model.layers[23], hidden, cs)
        online = streaming(*tensors)
    draft = [proposal(tok, lm, out, n) for n in (6, 12, 18, 21, 24, 27, 29)]
    return dict(model=trace.REPO, revision=trace.REV, prompt=trace.PROMPT, online=online,
                rotation=bf16(), muon=muon(lm, out), draft=draft)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model")
    parser.add_argument("--out", default="diagnostics.json")
    args = parser.parse_args()
    stats = run(*trace.load(args.model))
    Path(args.out).write_text(json.dumps(stats, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    print(stats["online"], stats["rotation"])
    for item in stats["draft"]:
        print(item["layers"], item["accepted"], item["target_probs"][0])
    print(stats["muon"])

