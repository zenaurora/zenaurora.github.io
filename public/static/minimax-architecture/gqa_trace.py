# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["torch==2.8.0", "transformers==4.57.3", "numpy==2.3.5"]
# ///
"""在公开 GQA 模型上复算代码补全。用 uv run gqa_trace.py，或 python gqa_trace.py --model 本地快照。
只读取固定版本的 safetensors 权重，不执行模型仓库中的脚本。
"""
import argparse
import json
from pathlib import Path

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

REPO = "HuggingFaceTB/SmolLM2-135M"
REV = "93efa2f097d58c2a74874c7e644dbc9b0cee75a2"
PROMPT = "def add(a, b):\n    return a +"


def load(snapshot=None):
    torch.set_num_threads(3)
    source = snapshot or REPO
    opts = {"local_files_only": True} if snapshot else {"revision": REV}
    tok = AutoTokenizer.from_pretrained(source, trust_remote_code=False, **opts)
    lm = AutoModelForCausalLM.from_pretrained(
        source, dtype=torch.float32, attn_implementation="eager",
        use_safetensors=True, trust_remote_code=False, **opts
    ).eval()
    return tok, lm


def ids(tok, text):
    return tok(text, add_special_tokens=False, return_tensors="pt").input_ids


def split_rope(x, cos, sin):
    # 在这个检查点里，第 r 维和第 r+32 维配对。
    a, b = x.chunk(2, dim=-1)
    return x * cos + torch.cat([-b, a], dim=-1) * sin


def qkv(layer, x, cs):
    """省略批维。返回 [头数, 长度, 每头维度]。"""
    a = layer.self_attn
    normed = layer.input_layernorm(x)
    def project(w):
        return w(normed).view(x.size(0), -1, a.head_dim).transpose(0, 1)
    q, k, v = (project(w) for w in (a.q_proj, a.k_proj, a.v_proj))
    return split_rope(q, *cs), split_rope(k, *cs), v


def gqa(q, k, v, mask):
    """不复制 KV。把查询头拆成 [KV 组, 组内头] 后再作矩阵乘法。"""
    h, n, d = q.shape
    g = k.size(0)
    by_group = q.view(g, h // g, n, d)
    score = (by_group @ k[:, None].transpose(-1, -2)) / d ** 0.5
    score = score.view(h, n, k.size(1)).masked_fill(~mask, -torch.inf)
    p = score.softmax(-1)
    out = p.view(g, h // g, n, -1) @ v[:, None]
    return score, p, out.view(h, n, v.size(2))


def last_token(lm, x):
    return lm.lm_head(lm.model.norm(x[-1]))


def words(tok, logits):
    v, i = logits.softmax(-1).topk(5)
    return [{"id": int(k), "piece": tok.decode(k), "p": float(y)}
            for k, y in zip(i, v)]


@torch.inference_mode()
def forward(lm, xids, cut="none", ref=None):
    """独立拼接每层。cut 只修改掩码，不改序列长度、分词或位置。"""
    x = lm.model.embed_tokens(xids)[0]
    t = len(x)
    cs = lm.model.rotary_emb(x[None], torch.arange(t)[None])
    mask = torch.ones(t, t, dtype=torch.bool).tril()
    if cut == "last":
        mask[-1, 5] = False
    if cut == "all_later":
        mask[6:, 5] = False
    rows, residuals = [], []
    for l, layer in enumerate(lm.model.layers):
        q, k, v = qkv(layer, x, cs)
        score, p, o = gqa(q, k, v, mask)
        attn = layer.self_attn.o_proj(o.transpose(0, 1).reshape(t, -1))
        if ref is not None:
            torch.testing.assert_close(x, ref.hidden_states[l][0], atol=2e-5, rtol=2e-5)
            torch.testing.assert_close(p, ref.attentions[l][0], atol=2e-5, rtol=2e-5)
            for a, b in zip((k, v), ref.past_key_values[l]):
                torch.testing.assert_close(a, b[0], atol=2e-5, rtol=2e-5)
            rows.append(dict(
                score=score[:, -1].tolist(), weight=p[:, -1].tolist(),
                v0=v[:, :, 0].tolist(), o0=o[:, -1, 0].tolist(),
                q0=q[:, -1, [0, 32]].tolist(), k0=k[:, 5, [0, 32]].tolist(),
            ))
        r = x + attn
        ff = layer.mlp(layer.post_attention_layernorm(r))
        if ref is not None:
            residuals.append([float(z[-1].norm()) for z in (x, attn, r, ff, r + ff)])
        x = r + ff
    logits = last_token(lm, x)
    if ref is not None:
        torch.testing.assert_close(logits, ref.logits[0, -1], atol=5e-5, rtol=2e-5)
    return logits, rows, residuals


@torch.inference_mode()
def experiment(tok, lm):
    xids = ids(tok, PROMPT)
    assert xids.tolist() == [[1604, 803, 24, 81, 28, 278, 727, 472, 1003, 253, 1232]]
    ref = lm(xids, use_cache=True, output_attentions=True, output_hidden_states=True)
    y, rows, residuals = forward(lm, xids, ref=ref)
    target = 278
    result = dict(
        model=REPO, revision=REV, prompt=PROMPT, ids=xids[0].tolist(),
        tokens=[tok.decode(i) for i in xids[0]], layers=rows, norms=residuals,
        top=words(tok, y), logits=[float(y[i]) for i in (278, 253)],
        manual_max_err=float((y - ref.logits[0, -1]).abs().max()),
    )
    cut_data = {}
    for cut in ["none", "last", "all_later"]:
        z = y if cut == "none" else forward(lm, xids, cut)[0]
        cut_data[cut] = dict(p_b=float(z.softmax(-1)[target]), top=words(tok, z))
    for letter in ["c", "x"]:
        new_ids = ids(tok, PROMPT.replace(", b", ", " + letter))
        assert new_ids.size() == xids.size() and (new_ids != xids).sum() == 1
        z = lm(new_ids).logits[0, -1]
        cut_data[letter] = dict(p_b=float(z.softmax(-1)[target]), top=words(tok, z))
    # 让 HF 用独立的四维加性掩码再跑一次。只改编号为 5 的 token 后，
    # 如果它没有任何出边通向后面的 token，最后位置的 logits 应完全相同。
    other = ids(tok, PROMPT.replace(", b", ", c"))
    for cut, first in [("last", 10), ("all_later", 6)]:
        allowed = torch.ones(11, 11, dtype=torch.bool).tril()
        allowed[first:, 5] = False
        mask4d = torch.zeros(1, 1, 11, 11).masked_fill(~allowed, -torch.inf)
        a, b = (lm(s, attention_mask=mask4d).logits[0, -1] for s in [xids, other])
        torch.testing.assert_close(a, forward(lm, xids, cut)[0], atol=1e-4, rtol=1e-5)
        cut_data[cut].update(p_b_with_c=float(b.softmax(-1)[target]),
                             max_logit_change=float((a - b).abs().max()))
        if cut == "all_later":
            torch.testing.assert_close(a, b, atol=1e-6, rtol=0)
    result["interventions"] = cut_data
    # 保存一个真实前馈通道，便于独立复算 SiLU 门控与 down 投影。
    layer = lm.model.layers[23]
    x = ref.hidden_states[23][0]
    cs = lm.model.rotary_emb(x[None], torch.arange(len(x))[None])
    q, k, v = qkv(layer, x, cs)
    mask = torch.ones(len(x), len(x), dtype=torch.bool).tril()
    _, _, o = gqa(q, k, v, mask)
    r = x + layer.self_attn.o_proj(o.transpose(0, 1).reshape(len(x), -1))
    u = layer.post_attention_layernorm(r)
    a, b = layer.mlp.gate_proj(u), layer.mlp.up_proj(u)
    f = layer.mlp.act_fn(a) * b
    torch.testing.assert_close(layer.mlp.down_proj(f) + r, ref.hidden_states[24][0],
                               atol=2e-5, rtol=2e-5)
    channel = int(f[-1].abs().argmax())
    result["ffn"] = dict(channel=channel, gate=float(a[-1, channel]), up=float(b[-1, channel]),
                         activation=float(f[-1, channel]), norm=residuals[23])
    z = layer.input_layernorm(x)
    result["rope"] = dict(before_q=layer.self_attn.q_proj(z)[-1, [0, 32]].tolist(),
                          before_k=layer.self_attn.k_proj(z)[5, [0, 32]].tolist(),
                          after_q=q[0, -1, [0, 32]].tolist(), after_k=k[0, 5, [0, 32]].tolist())
    # 用前 10 个 token 预填充，再喂位置 10 的加号。与 11 个一起前向比较。
    prev = lm(xids[:, :-1], use_cache=True).past_key_values
    before = list(prev[0][0].shape)
    dec = lm(xids[:, -1:], past_key_values=prev, use_cache=True)
    err = float((dec.logits[0, -1] - ref.logits[0, -1]).abs().max())
    assert err < 1e-3
    result["decode"] = dict(before=before, after=list(dec.past_key_values[0][0].shape),
                            max_err=err, top=words(tok, dec.logits[0, -1]))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", help="包含 config、tokenizer 和 safetensors 的本地目录")
    parser.add_argument("--out", default="trace.json")
    args = parser.parse_args()
    result = experiment(*load(args.model))
    Path(args.out).write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    print("手写注意力与模型 30 层逐层一致。最大 logit 差", result["manual_max_err"])
    print("增量解码最大 logit 差", result["decode"]["max_err"])
    for name, data in result["interventions"].items():
        print(name, "P(␠b) =", round(data["p_b"], 7), "第一候选", data["top"][0])

