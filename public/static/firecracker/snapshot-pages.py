"""Firecracker 第十一课。用两个私有映射观察写时复制，不涉及虚机。"""
import mmap
import tempfile


def main():
    with tempfile.TemporaryFile() as backing:
        backing.write(b"A")
        backing.truncate(mmap.PAGESIZE)
        backing.flush()
        with mmap.mmap(backing.fileno(), 0, access=mmap.ACCESS_COPY) as first, \
             mmap.mmap(backing.fileno(), 0, access=mmap.ACCESS_COPY) as second:
            assert first[:1] == second[:1] == b"A"
            first[:1] = b"B"
            backing.seek(0)
            seen = (first[:1], second[:1], backing.read(1))
            assert seen == (b"B", b"A", b"A")
            print("第一份映射、第二份映射、原文件", *[x.decode() for x in seen])


if __name__ == "__main__":
    main()
