# 从 minimax 报告中学架构和算法的细节 · 实验记录

这组实验研究一个编程补全中，历史位置怎样影响输出。所有脚本在 CPU 上运行。只看结果无需下载模型。数据文件和脚本采用相同的基础名，层、头、块、token 和样本都从 0 编号。

## 先核对随包数据

在解压后的实验目录执行下面的命令。只用 Python 3.9 或更新版本的标准库，无须安装深度学习框架。脚本会从原始记录重算概率、已选块、专家计数、窗口目标和采样校正，检查关键结果是否一致。这里没有重跑神经网络。

```sh
python3 check.py
```

## 复跑小模型

这些脚本写有 [uv 的脚本依赖声明](https://docs.astral.sh/uv/guides/scripts/)。可用 uv 选择 Python 3.12。我们使用 CPU、Python 3.12、PyTorch 2.8.0、Transformers 4.57.3、Tokenizers 0.22.2、NumPy 2.3.5。首次运行需联网安装依赖，安装量随平台而异。另外，[SmolLM2-135M 基座](https://huggingface.co/HuggingFaceTB/SmolLM2-135M/tree/93efa2f097d58c2a74874c7e644dbc9b0cee75a2)权重约 269 MB，分词器约 2 MB，后续脚本复用相同快照。已有本地快照时加 `--model /path/to/SmolLM2-135M`。读取 safetensors，不运行权重仓库的自定义代码。

先在单独目录保存新结果，以便和原始记录对读。文件路径示例适合 macOS 和 Linux。若想让 `check.py` 读取新结果，在全部复跑后把 `check.py` 复制到 `rerun` 再执行。

```sh
mkdir -p rerun
uv run --python 3.12 gqa_trace.py --out rerun/trace.json
uv run --python 3.12 edges.py --out rerun/edges.json
uv run --python 3.12 indexer.py --seed 7 --out rerun/indexer.json
uv run --python 3.12 indexer.py --seed 13 --out rerun/indexer-13.json
uv run --python 3.12 indexer.py --seed 29 --out rerun/indexer-29.json
uv run --python 3.12 ablation.py --out rerun/ablation.json
uv run --python 3.12 diagnostics.py --out rerun/diagnostics.json
uv run --python 3.12 sensitivity.py --out rerun/sensitivity.json
```

| 对应文章 | 文件 | 重点看哪些字段 |
| --- | --- | --- |
| 导读、GQA、缓存 | `gqa_trace.py`、`trace.json` | `layers[23]` 的 score、weight、v0、o0 均围绕末行。v0 是每个 KV 组各历史行的第一个值通道。interventions 记录改变掩码后的完整前向，decode 比较增量与整段输出 |
| 两代 MSA、索引蒸馏 | `indexer.py`、`indexer*.json` | 训练 128 条前缀。logs 的 same 和 shift 来自两组各 32 条留出样本。score、pool、weights 和 next_b 来自额外一条演示前缀。diagnostic 是另一条头间偏好不一致的留出样本 |
| 跨头约束 | `ablation.py`、`ablation.json` | 8 个种子，每个种子分别训练逐头 KL 和联合 KL 两个模型。mean_lse_range 使用全部 20 个非局部窗口，flips 是切换推理时归一化方式后改变可选块的数量 |
| 在线 softmax、Muon、推测采样 | `diagnostics.py`、`diagnostics.json` | online、rotation、muon、draft。梯度只取单条短提示的一个预测目标，原始梯度按 Frobenius 范数缩放。词表概率校正在全词表核对，展示时仅保留少数候选 |
| 舍入和草稿的敏感性 | `sensitivity.py`、`sensitivity.json` | quant 复用索引器配对实验的 8 个联合目标种子。前 32 条更换参数名，后 32 条改模板。overlap 使用同一组 64 条输入。四位舍入为教学实现，提前读出隐藏层也没有训练成草稿模型 |
| 结尾的逐层干预 | `edges.py`、`edges.json` | 对 `[10, 5]` 这一条直接边逐层干预。only_layer 只挡一层，strongest 只挡该层原本权重最高的一个头，keep_one 只在指定层保留此边，prefix 和 suffix 为含该层的连续遮挡 |

不同硬件、数值精度和框架版本可能使末位数字或并列项顺序不同。普通前向用 FP32，若干数值诊断将已算出的张量转为 FP64 分析。训练脚本冻结 GPT 风格的因果语言模型，只更新小索引器。模型基座和新开实验得到的数值不能当作正式 M4 的性能。

## 可选的 M3 局部前向

Built with MiniMax M3

本节使用 [MiniMax-M3 的公开权重](https://huggingface.co/MiniMaxAI/MiniMax-M3/tree/8f11016727d9e05be3ca12d45ce8ad88ccb2bafe)。请先阅读[原模型许可](https://huggingface.co/MiniMaxAI/MiniMax-M3/blob/8f11016727d9e05be3ca12d45ce8ad88ccb2bafe/LICENSE)。实验包不包含任何模型权重。运行时需要支持 HTTP Range 的网络。脚本按需取分词器、头信息和 142 个张量区间，张量净载荷 2,243,300,352 字节，约 2.24 GB。还需为解码、浮点转换和计算留出内存。若源站没有返回指定区间，脚本会停止，防止意外读取完整分片。已有完整区间缓存时可去掉 `--fetch`。

```sh
mkdir -p rerun
uv run --python 3.12 m3_layer.py --fetch --cache m3-early --out rerun/m3.json
```

读取的范围是用到的词嵌入行、前三层、以及第 3 层的注意力与路由。把 BF16 权重转为 FP32 执行，使用逐头归一化、部分 RoPE、SwiGLU-OAI 和因果块掩码。核对了末行的显式计算与缩放点积注意力、按名单取行与全分数掩码的结果。没有加载完整 M3 的剩余层，也没有把这次复算当作官方推理引擎的逐位对照。

- `groups[g].picked` 是按块号排序后的入选表。scores 是强制保留当前块之前的块内最大分数。retained 用本层相同输入临时恢复全注意力得到。
- `routing.examples` 的专家混合权重按 after 的顺序排列，原始分数则按 candidates 排列。axis_demo 是在真实文本分数上改选取轴的对照。tc_pairs 的每行是一份专家名单，ec_pairs 的每行是一位专家选择的相对位置。加 2,945 即可还原到原序列的绝对位置。
- M4 的参数规格和规模实验参见 [M4 主报告](https://arxiv.org/abs/2612.11484v1)、[MSA2](https://arxiv.org/abs/2612.07395v1) 和 [MFlashKV](https://arxiv.org/abs/2612.09588v1)。M3 的选块依据 [MSA](https://arxiv.org/abs/2606.13392v2) 及发布配置，草稿原理依据[推测采样](https://arxiv.org/abs/2211.17192)及 [DSpark](https://arxiv.org/abs/2607.05147v1)。
