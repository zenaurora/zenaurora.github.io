"""只需 Python 3.9+ 标准库。离线核对实验记录、矩阵维度、选块及概率守恒。"""
import json
import math
from pathlib import Path
from statistics import mean
from collections import Counter

HERE = Path(__file__).resolve().parent


def read(name):
    return json.loads((HERE / (name + ".json")).read_text(encoding="utf-8"))


def zip_equal(x, y):
    assert len(x) == len(y)
    return zip(x, y)


def close(x, y, tol=1e-5):
    if abs(x - y) > tol or not math.isfinite(x-y):
        raise ValueError(f"{x} 与 {y} 不符")


def softmax(xs):
    y = [math.exp(x-max(xs)) for x in xs]
    return [x/sum(y) for x in y]


def check():
    data = read("trace")
    assert len(data["ids"]) == 11 and len(data["layers"]) == 30
    for row in data["layers"]:
        assert len(row["v0"]) == 3 and len(row["score"]) == 9
        for i in range(9):
            weights = softmax(row["score"][i])
            for x, y in zip_equal(weights, row["weight"][i]):
                close(x, y)
            close(sum(p*v for p, v in zip_equal(weights,row["v0"][i//3])), row["o0"][i])
    assert data["interventions"]["all_later"]["max_logit_change"] == 0
    edges = read("edges")
    for k in ("only_layer", "strongest", "prefix", "suffix", "keep_one"):
        assert len(edges[k]) == 30
    close(edges["normal"][0], data["interventions"]["none"]["p_b"], .0001)
    close(edges["prefix"][-1], data["interventions"]["last"]["p_b"], .0001)
    close(edges["keep_one"][23], .9815, .0001)
    print("通过　30 层 GQA、270 行概率、V 混合与连接干预")

    m3 = read("m3")
    for g in m3["groups"]:
        selected = set(g["picked"])
        best = set(sorted(range(24),key=lambda i:g["scores"][i],reverse=True)[:15])
        assert selected == best | {24}
        assert g["n"] == 1921
        close(sum(g["dense_mass"]), 1.)
        close(sum(g["dense_mass"][i] for i in selected), g["retained"])
        first = g["first_head"]
        close(first["dense_b"]/first["retained"], first["sparse_b"])
    m = m3["routing"]["axis_demo"]
    assert all(n == 4 for n in map(len,m["tc_pairs"]+m["ec_pairs"]))
    for key, result in (("tc_pairs","tc_load"),("ec_pairs","ec_per_row")):
        cnt=Counter(i for batch in m[key] for i in batch)
        assert [cnt[i] for i in range(128)] == m[result]
    for ex in m3["routing"]["examples"]:
        raw = dict(zip_equal(ex["candidates"],ex["raw"]))
        den = sum(raw[i] for i in ex["after"])
        for i,w in zip_equal(ex["after"],ex["weights"]):
            close(2*raw[i]/den,w)
    print("通过　M3 的四份 Top-16、两种路由轴与加权系数")

    runs = read("ablation")
    for name in ("indexer","indexer-13","indexer-29"):
        x = read(name)
        assert len(x["tokens"]) == 96
        assert all(len(r) == 20 for r in x["score"])
        for row in x["pool"]: close(sum(row),1.)
        for b in range(5):
            t = max(max(q[b*4:b*4+4]) for q in x["score"])
            close(t,x["block"][b])
        for windows, teacher in ((list(range(20)),x["teacher"]),
                                  (list(range(4))+[x["selected"]*4+i for i in range(4)],x["selected_teacher"])):
            for h, distribution in enumerate(teacher):
                group=x["weights"][3*h:3*h+3]
                local=[[sum(row[4*w:4*w+4]) for w in windows] for row in group]
                for j, target in enumerate(distribution):
                    close(mean(masses[j]/sum(masses) for masses in local),target)
        run=next(t for t in runs if t["seed"]==x["seed"] and t["loss"]=="joint")
        for key in ["same","shift"]:
            close(run[key]["mass"],x["logs"][-1][key]["mass"])
    assert len(runs)==16
    print("通过　探针、压缩键打分、两种教师分布及配对对照")

    z=read("diagnostics")
    close(z["online"]["correct"],data["layers"][23]["o0"][0])
    assert z["online"]["err"] < 1e-10
    assert z["muon"]["grad_sv"][9]>.001 and z["muon"]["grad_sv"][10]<1e-6
    for draft in z["draft"]:
        assert draft["max_error"]<1e-10
        for a in draft["target_probs"]:
            close(a["p"], min(a["p"],a["q"])+(1-draft["accepted"])*a["recovery"],1e-10)
    test=read("sensitivity")
    q=[case for r in test["quant"] for case in r["cases"]]
    assert len(q)==512 and sum(i["switched"] for i in q)==24
    for i in q:
        if i["gap"]>2*i["error"]: assert not i["switched"]
    assert len(test["overlap"])==64
    print("通过　在线 softmax、查询梯度、舍入稳定条件与词表采样校正")


if __name__=="__main__":
    if not __debug__:
        raise RuntimeError("请勿添加 -O，否则断言会被关闭。")
    check()
