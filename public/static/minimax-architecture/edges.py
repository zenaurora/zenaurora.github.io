# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["torch==2.8.0", "transformers==4.57.3", "numpy==2.3.5"]
# ///
"""在每个深度分别干预同一条注意力连接，验证注意力峰与输出因果效应之间的差异。"""
import argparse
import json
from pathlib import Path

import torch
import gqa_trace as trace


@torch.inference_mode()
def run(tok, lm):
    ids = trace.ids(tok, trace.PROMPT)
    original = lm(ids, use_cache=False, output_attentions=True)
    attn = [a[0, :, 10, 5] for a in original.attentions]
    plans = [[[] for _ in range(30)]]
    info = [("normal", -1)]
    for i in range(30):
        for mode in ["only_layer", "strongest", "prefix", "suffix", "keep_one"]:
            masks = [[] for _ in range(30)]
            for l in range(30):
                if mode=="strongest" and i==l:
                    masks[l] = [int(attn[i].argmax())]
                if ((mode=="only_layer" and i==l) or (mode=="prefix" and l<=i)
                   or (mode=="suffix" and l>=i) or (mode=="keep_one" and i!=l)):
                    masks[l] = list(range(9))
            plans.append(masks)
            info.append((mode, i))
    allow = torch.zeros(len(plans), 30, 9, dtype=torch.bool)
    for b, entries in enumerate(plans):
        for j, heads in enumerate(entries):
            allow[b, j, heads] = True
    result={}
    for lo in range(0, len(plans), 6):
        todo = allow[lo:lo+6]
        hooks=[]
        def intercept(layer):
            def hook(module, args, kwargs):
                # 只对最后一行、位置 5、指定的层与头加掩码。其他因果掩码保持不变。
                mask = kwargs["attention_mask"].expand(len(todo), 9, -1, -1).clone()
                mask[:, :, 10, 5].masked_fill_(todo[:, layer], -torch.inf)
                kwargs["attention_mask"] = mask
                return args, kwargs
            return hook
        try:
            for j, layer in enumerate(lm.model.layers):
                hooks.append(layer.self_attn.register_forward_pre_hook(intercept(j), with_kwargs=True))
            answer=lm(ids.repeat(len(todo), 1), use_cache=False, output_attentions=True)
            for j, weights in enumerate(answer.attentions):
                assert (weights[:, :, 10, 5][todo[:, j]] == 0).all()
            probs=answer.logits[:, -1].double().softmax(-1)
            for i, prob in enumerate(probs):
                mode, layer=info[i+lo]
                result.setdefault(mode,[]).append(float(prob[278]))
        finally:
            for h in hooks: h.remove()
    assert abs(result["prefix"][-1]-result["suffix"][0])<1e-5
    assert abs(result["normal"][0]-0.99083)<1e-4
    assert abs(result["prefix"][-1]-0.407)<1e-3
    result["heads"]=[int(w.argmax()) for w in attn]
    result["peaks"]=[float(w.max()) for w in attn]
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model")
    parser.add_argument("--out", default="edges.json")
    args = parser.parse_args()
    answer = run(*trace.load(args.model))
    Path(args.out).write_text(json.dumps(answer, allow_nan=False), encoding="utf-8")
    for k,y in answer.items():
        if len(y)>1: print(k, "L23", y[23], "min", y.index(min(y)),min(y),"max",y.index(max(y)),max(y))
