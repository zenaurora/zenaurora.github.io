"""Run with Python 3.12, tokenizers 0.22.2 and renderers 87efbcee. No model weights."""
import hashlib
import sys
from pathlib import Path

from renderers.intellect4 import Intellect4Renderer, RETURN
from tokenizers import Tokenizer


class Adapter:
    """Single-threaded adapter for the two methods used during rendering."""

    def __init__(self, path):
        assert hashlib.sha256(path.read_bytes()).hexdigest() == (
            "d530214eb867f380ca0f76c1f2064439b4b1bd6e5056cbff1100fb4088b695ac"
        )
        self.backend = Tokenizer.from_file(str(path))

    def convert_tokens_to_ids(self, token):
        return self.backend.token_to_id(token)

    def encode(self, text, *, add_special_tokens=False, split_special_tokens=False):
        self.backend.encode_special_tokens = split_special_tokens
        return self.backend.encode(text, add_special_tokens=add_special_tokens).ids


def measure(tok):
    renderer = Intellect4Renderer(tok)
    rows = ["r7 2 OK\n", "r7 1 ERR\n", "r8 1 ERR\n"]
    rows += [f"r{i} 1 OK\n" for i in range(1000, 2000)]
    # Hold every other message fixed. Only the tool's return value changes.
    turns = [
        {"role": "user", "content": "按每个请求最大的重试编号统计最终失败数。"},
        {"role": "assistant", "tool_calls": [{
            "id": "log1", "type": "function",
            "function": {"name": "ipython", "arguments": {"code": "show(rows)"}},
        }]},
        {"role": "tool", "tool_call_id": "log1", "content": ""},
        {"role": "assistant", "content": "1"},
    ]
    before = renderer.render(turns[:2]).token_ids
    print("prefix", len(before), "last ID", before[-1])
    assert before[-1] == 128016
    for content in ("".join(rows), "".join(rows[:3]), RETURN):
        turns[2]["content"] = content
        seq = renderer.render(turns)
        assert seq.token_ids[:len(before)] == before
        assert all(not m for i, m in zip(seq.message_indices, seq.sampled_mask) if i == 2)
        ids = tok.encode(content, split_special_tokens=True)
        print("bytes, body, full, sampled:", len(content.encode()), len(ids),
              len(seq.token_ids), sum(seq.sampled_mask))
        if content == RETURN:
            assert seq.token_ids.count(128016) == 2
            assert any(seq.token_ids[i:i+len(ids)] == ids for i in range(len(seq.token_ids)))
            print("control vs text", tok.encode(RETURN), ids)
        if content == "".join(rows[:3]):
            parts = [len(renderer.render(turns[:i]).token_ids) for i in range(1, 5)]
            lengths = [b - a for a, b in zip([0] + parts, parts)]
            assert lengths == [29, 20, 28, 6]
            print("turn lengths", lengths, "answer", seq.token_ids[-6:])
    for s in ("0", "1", "2"):
        print(repr(s), tok.encode(s))


if __name__ == "__main__":
    measure(Adapter(Path(sys.argv[1])))
