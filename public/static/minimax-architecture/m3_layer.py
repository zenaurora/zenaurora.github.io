# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["torch==2.8.0", "tokenizers==0.22.2", "requests>=2.32,<3", "numpy==2.3.5"]
# ///
"""用公开 MiniMax-M3 的早期权重重算首个稀疏层 L3 的末行注意力。
uv run m3_layer.py --fetch 先按 Range 取约 2.3 GB 数据，随后只需 uv run m3_layer.py。
只下载公开 safetensors 中用到的区间。遵守原模型许可，不分发参数。
https://huggingface.co/MiniMaxAI/MiniMax-M3/blob/main/LICENSE
"""
import argparse
import concurrent.futures
import json
import math
import time
from pathlib import Path

import requests
import torch
from tokenizers import Tokenizer
from torch.nn import functional as F

REV = "8f11016727d9e05be3ca12d45ce8ad88ccb2bafe"
BASE = "https://huggingface.co/MiniMaxAI/MiniMax-M3/resolve/" + REV + "/"
PREFIX = "language_model.model."
SIZE = 3073
HEAD = 128
BLOCK = 128
GROUP = 16


def make_prompt(tokenizer):
    """确定性生成一个代码前缀。截取最后 3073 枚 token，无聊天模板和 BOS。"""
    ops = ["+", "-", "*", "/"]
    helpers = [
        f"def combine_{i}(left, right):\n"
        f'    """Apply operator {ops[i % 4]} to both arguments."""\n'
        f"    return left {ops[i % 4]} right\n\n"
        for i in range(128)
    ]
    # 把函数签名和末尾的补全位置隔开。中间为可以运行的注释样例。
    doc = "\n".join(f"    >>> add({i}, 1)\n    {i + 1}" for i in range(44))
    suffix = 'def add(a, b):\n    """Return the sum.\n' + doc + '\n    """\n    return a +'
    ids = tokenizer.encode("".join(helpers) + suffix, add_special_tokens=False).ids[-SIZE:]
    assert len(ids) == SIZE
    return ids


def fetch_file(path, filename, lo=None, hi=None):
    """下载半开区间 [lo,hi)。不支持部分读取时中止，避免意外下载整个权重分片。"""
    partial = lo is not None
    if path.exists() and (not partial or path.stat().st_size == hi - lo):
        return
    headers = {"Range": f"bytes={lo}-{hi-1}"} if partial else {}
    for attempt in range(4):
        try:
            with requests.get(BASE + filename, headers=headers, stream=True, timeout=(15, 90)) as r:
                r.raise_for_status()
                if partial and (r.status_code != 206 or not r.headers.get(
                        "Content-Range", "").startswith(f"bytes {lo}-{hi-1}/")):
                    raise ValueError("源站没有返回所请求的部分区间")
                tmp = path.with_suffix(".part")
                with tmp.open("wb") as f:
                    for chunk in r.iter_content(1024**2):
                        f.write(chunk)
                if partial and tmp.stat().st_size != hi - lo:
                    raise OSError("权重区间未完整传输")
                tmp.replace(path)
            return
        except (requests.RequestException, OSError):
            if attempt == 3:
                raise
            time.sleep(1 + attempt)


def shard(n):
    return f"model-{n:05d}-of-00059.safetensors"


def header(cache, i):
    raw = (cache / f"header{i}.data").read_bytes()
    n = int.from_bytes(raw[:8], "little")
    assert 0 < n < len(raw) - 8
    return n + 8, json.loads(raw[8:8 + n])


def plan(cache, tokens):
    jobs, arrays = [], {}
    for i in (1, 2, 3):
        offset, items = header(cache, i)
        for name, meta in items.items():
            if not name.startswith(PREFIX):
                continue
            key = name[len(PREFIX):]
            lo, hi = [offset + v for v in meta["data_offsets"]]
            if key == "embed_tokens.weight":
                # 将相邻词表行合并读取，避免数百个小请求。
                cols = meta["shape"][1]
                assert cols == 6144 and meta["dtype"] == "BF16"
                spans = []
                for j in sorted(set(tokens)):
                    if not spans or j - spans[-1][-1] > 48:
                        spans.append([j])
                    else:
                        spans[-1].append(j)
                for span in spans:
                    first, last = span[0], span[-1] + 1
                    path = cache / f"rows-{first}-{last}.bin"
                    jobs.append((path, shard(i), lo + first * 2 * cols, lo + last * 2 * cols))
                    arrays[f"rows:{first}"] = (path, "BF16", [last - first, cols])
            elif key.startswith(("layers.0.", "layers.1.", "layers.2.", "layers.3.")):
                if ".experts." in key or ".shared_experts." in key:
                    continue
                path = cache / (key + ".bin")
                arrays[key] = (path, meta["dtype"], meta["shape"])
                jobs.append((path, shard(i), lo, hi))
    assert sum(job[3] - job[2] for job in jobs) < 2_600_000_000
    return jobs, arrays


def prepare(cache, download):
    if download:
        cache.mkdir(exist_ok=True, parents=True)
        for name in ["config.json", "tokenizer.json"]:
            fetch_file(cache / name, name)
        for n in [1, 2, 3]:
            fetch_file(cache / f"header{n}.data", shard(n), 0, 100001)
    if not (cache / "tokenizer.json").exists():
        raise SystemExit("请先加 --fetch 下载固定版本的早期权重。")
    tok = Tokenizer.from_file(str(cache / "tokenizer.json"))
    tokens = make_prompt(tok)
    jobs, arrays = plan(cache, tokens)
    print(len(jobs), "ranges,", sum(hi-lo for _, _, lo, hi in jobs), "bytes", flush=True)
    if download:
        with concurrent.futures.ThreadPoolExecutor(3) as pool:
            list(pool.map(lambda params: fetch_file(*params), jobs))
    for path, _, lo, hi in jobs:
        if not path.exists() or path.stat().st_size != hi - lo:
            raise ValueError("请加 --fetch 重新获取 " + path.name)
    return tok, tokens, arrays


def read(arrays, key):
    path, dtype, shape = arrays[key]
    return torch.from_file(str(path), size=math.prod(shape),
                           dtype={"BF16": torch.bfloat16, "F32": torch.float32}[dtype]).reshape(shape)


def embed(arrays, tokens):
    table = {}
    for k in arrays:
        if k.startswith("rows:"):
            first = int(k.split(":")[1])
            for j, row in enumerate(read(arrays, k)):
                table[j + first] = row
    return torch.stack([table[i] for i in tokens]).float()


def norm(x, delta):
    return F.rms_norm(x, (x.shape[-1],), weight=1 + delta.float(), eps=1e-6)


def rotate(x):
    # M3 的部分 NeoX RoPE，前 64 维拆成两半，另外 64 维保持不动。
    angle = torch.arange(x.size(0))[:, None, None] * 5_000_000 ** (-torch.arange(32) / 32)
    a, b, tail = x.split([32, 32, 64], dim=-1)
    return torch.cat((a * angle.cos() - b * angle.sin(),
                      a * angle.sin() + b * angle.cos(), tail), -1)


def project(u, w, part):
    base = "self_attn." + part
    v = F.linear(u, w(base + "_proj.weight")).view(len(u), -1, HEAD)
    return rotate(norm(v, w(base + "_norm.weight")))


def dense(q, k, v):
    pieces = []
    for g in range(4):
        qi = q[:, g * GROUP:(g + 1) * GROUP].transpose(0, 1)
        ki, vi = k[:, g], v[:, g]
        result = F.scaled_dot_product_attention(
            qi[None], ki.expand(1, GROUP, -1, -1), vi.expand(1, GROUP, -1, -1),
            is_causal=True)[0]
        # 独立显式重算末行以查分组、转置和掩码。
        plain = (qi[:, -1] @ ki.T / math.sqrt(HEAD)).softmax(-1) @ vi
        torch.testing.assert_close(result[:, -1], plain, atol=1e-4, rtol=3e-4)
        pieces.append(result.transpose(0, 1))
    return torch.cat(pieces, dim=1).flatten(1)


def sparse_tail(q, k, v, iq, ik, count):
    """只取 L3 末尾 count 个位置。先按组给可见位置打分，然后按块选 Top-16。"""
    total = len(q)
    places = torch.arange(total - count, total)
    block_ids = torch.arange(total) // BLOCK
    visible = torch.arange(total)[None, :] <= places[:, None]
    rows, report = [], []
    for g in range(4):
        scores = iq[-count:, g] @ ik[:, 0].T / math.sqrt(HEAD)
        scores.masked_fill_(~visible, -torch.inf)
        padded = F.pad(scores, (0, -total % BLOCK), value=-torch.inf)
        block_scores, best = padded.view(count, -1, BLOCK).max(-1)
        forced = block_scores.clone()
        forced[torch.arange(count), places // BLOCK] = torch.inf
        picked = forced.topk(16, dim=-1).indices
        take = torch.zeros_like(forced, dtype=torch.bool).scatter_(1, picked, True)
        mask = visible & take[:, block_ids]
        qi = q[-count:, g * GROUP:(g + 1) * GROUP]
        logits = qi @ k[:, g].T / math.sqrt(HEAD)
        prob = logits.masked_fill(~mask[:, None], -torch.inf).softmax(-1)
        o = prob @ v[:, g]
        # 同一个末行，再用真实的 gather 计算。未选 KV 完全不参与这次点积。
        chosen = mask[-1].nonzero().flatten()
        assert len(chosen) == (16 - 1) * BLOCK + (total - 1) % BLOCK + 1
        direct = (qi[-1] @ k[chosen, g].T / math.sqrt(HEAD)).softmax(-1) @ v[chosen, g]
        torch.testing.assert_close(o[-1], direct, rtol=1e-4, atol=1e-4)
        rows.append(o.flatten(1))
        full = logits[-1].softmax(-1)
        mass = F.pad(full.mean(0), (0, -total % BLOCK)).view(-1, BLOCK).sum(-1)
        report.append(dict(scores=block_scores[-1].tolist(), picked=picked[-1].sort().values.tolist(),
                           peaks=(torch.arange(len(mass)) * BLOCK + best[-1]).tolist(),
                           n=len(chosen), dense_mass=mass.tolist(), retained=float(mass[take[-1]].sum()),
                           first_head=dict(retained=float(full[0, chosen].sum()),
                                           dense_b=float(full[0, 2487]),
                                           sparse_b=float(prob[-1, 0, 2487]),
                                           peak19=int(2432 + prob[-1, 0, 2432:2560].argmax()))))
    return torch.cat(rows, dim=1), report


def route(u, w, ids, tok):
    raw = F.linear(u, w("block_sparse_moe.gate.weight")).sigmoid()
    bias = w("block_sparse_moe.e_score_correction_bias")
    picks = (raw + bias).topk(4, dim=1).indices
    before = raw.topk(4, dim=1).indices
    selected = raw.gather(1, picks)
    weights = 2.0 * selected / selected.sum(-1, keepdim=True)
    changed = (before.sort().values != picks.sort().values).any(-1)
    examples = []
    for i in reversed(range(len(u))):
        if i != len(u)-1 and not changed[i]:
            continue
        candidates = sorted(set(before[i].tolist() + picks[i].tolist()))
        examples.append(dict(position=len(ids) - len(u) + i, token=tok.decode([ids[len(ids)-len(u)+i]]),
                             before=before[i].tolist(), after=picks[i].tolist(),
                             candidates=candidates, raw=raw[i, candidates].tolist(),
                             adjusted=(raw[i]+bias)[candidates].tolist(), weights=weights[i].tolist()))
        if len(examples) == 2:
            break
    # 在原始文本分数上对比两种轴向选择。EC 是换规则的反事实，不代表 M3 真实视觉路由。
    c = math.ceil(4 * len(raw) / raw.size(1))
    tc = torch.zeros_like(raw, dtype=torch.bool).scatter_(1, before, True)
    ec = torch.zeros_like(tc).scatter_(0, raw.topk(c, dim=0).indices, True)
    assert tc.sum() == ec.sum() == 512
    demo = dict(experts=raw.size(1), c=c, tc_load=tc.sum(0).tolist(),
                ec_per_row=ec.sum(1).tolist(), text=[tok.decode([i]) for i in ids[-len(u):]],
                tc_pairs=before.tolist(), ec_pairs=raw.topk(c, dim=0).indices.T.tolist())
    return dict(queries=len(u), changed=int(changed.sum()), examples=examples, axis_demo=demo)


@torch.inference_mode()
def run(tok, ids, arrays):
    torch.set_num_threads(4)
    x = embed(arrays, ids)
    norms = [float(x[-1].norm())]
    for layer in range(4):
        print("L", layer, "residual norm", norms[-1], flush=True)
        def w(name):
            return read(arrays, f"layers.{layer}." + name).float()
        u = norm(x, w("input_layernorm.weight"))
        q, k = project(u, w, "q"), project(u, w, "k")
        v = F.linear(u, w("self_attn.v_proj.weight")).view(len(u), 4, HEAD)
        if layer == 3:
            iq, ik = project(u, w, "index_q"), project(u, w, "index_k")
            out, groups = sparse_tail(q, k, v, iq, ik, 128)
            r = x[-len(out):] + F.linear(out, w("self_attn.o_proj.weight"))
            routing = route(norm(r, w("post_attention_layernorm.weight")), w, ids, tok)
            assert ids.index(287) == 2487 and tok.decode([ids[2487]]) == " b"
            for g in groups:
                g["peak_tokens"] = [tok.decode([ids[i]]) for i in g["peaks"]]
                g["first_head"]["peak19_token"] = tok.decode([ids[g["first_head"]["peak19"]]])
            return dict(model="MiniMaxAI/MiniMax-M3", revision=REV, query=len(ids)-1,
                        signature=ids.index(287),
                        groups=groups, routing=routing, norms=norms,
                        end=tok.decode(ids[-16:]))
        r = x + F.linear(dense(q, k, v), w("self_attn.o_proj.weight"))
        del q, k, v
        z = norm(r, w("post_attention_layernorm.weight"))
        gate = F.linear(z, w("mlp.gate_proj.weight")).clamp_max_(7)
        up = F.linear(z, w("mlp.up_proj.weight")).clamp_(-7, 7)
        ff = gate * torch.sigmoid(1.702 * gate) * (up + 1)
        x = r + F.linear(ff, w("mlp.down_proj.weight"))
        norms.append(float(x[-1].norm()))
        del gate, up, ff, u, z, r


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--cache", type=Path, default=Path("m3-early"))
    p.add_argument("--fetch", action="store_true", help="从公开模型库取所需的权重片段")
    p.add_argument("--out", type=Path, default=Path("m3.json"))
    args = p.parse_args()
    data = run(*prepare(args.cache, args.fetch))
    args.out.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    for g, row in enumerate(data["groups"]):
        print("组", g, row["picked"], row["n"], "保留权重", round(row["retained"], 6))
    print("末尾 128 个位置中，有", data["routing"]["changed"], "处路由名单因偏置改变。")
