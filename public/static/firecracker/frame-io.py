"""第八课。用本机 Unix 数据报演示一次 readv 和一次 writev 的边界。"""
import os
import socket


def main():
    # 每次写入形成一条数据报。用 B 标出第二条的开头。
    sender, receiver = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
    with sender, receiver:
        receiver.settimeout(1)
        for sizes in [(1536, 1536), (1536,)]:
            sent = os.writev(sender.fileno(), [b"A" * 100, b"A" * 50, b"A" * 1850])
            assert sent == 2000
            sender.sendall(b"B")
            buffers = [bytearray(b"." * n) for n in sizes]
            count = os.readv(receiver.fileno(), buffers)
            data = b"".join(buffers)
            assert count == min(sent, sum(sizes))
            assert data == b"A" * count + b"." * (len(data) - count)
            following = receiver.recv(2048)
            assert following == b"B"
            lengths = [part.count(b"A") for part in buffers]
            print(sizes, "读到", count, "分布", lengths, "下次读到", following.decode())


if __name__ == "__main__":
    main()
