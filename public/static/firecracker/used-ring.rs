// Firecracker 第七课。单线程算术模型，只模拟 used 环的槽位、发布和 EVENT_IDX 判定。
// 对照 4c4355622 的 src/vmm/src/devices/virtio/queue.rs。
use std::num::Wrapping;

const SIZE: usize = 16;

#[derive(Clone)]
struct Ring {
    entries: [(u16, u32); SIZE],
    next: Wrapping<u16>,
    published: u16,
    added: Wrapping<u16>,
}

impl Ring {
    fn add(&mut self, head: u16, len: u32) {
        assert!(usize::from(head) < SIZE);
        let slot = usize::from(self.next.0) & (SIZE - 1);
        self.entries[slot] = (head, len);
        self.next += Wrapping(1);
        self.added += Wrapping(1);
        println!(
            "槽 {slot:2} ← id {head:2}  next_used {}  used.idx {}",
            self.next, self.published
        );
    }

    fn publish(&mut self) {
        // 这里没有并发读者。真实设备在写共享索引前还要做内存排序。
        self.published = self.next.0;
    }

    fn prepare_kick(&mut self, event: u16) -> bool {
        let new = self.next;
        let old = new - self.added;
        self.added = Wrapping(0);
        new - Wrapping(event) - Wrapping(1) < new - old
    }
}

fn main() {
    let start = u16::MAX;
    let mut ring = Ring {
        entries: [(0, 0); SIZE],
        next: Wrapping(start),
        published: start,
        added: Wrapping(0),
    };
    ring.add(12, 4097);
    ring.add(7, 4097);
    assert_eq!(ring.published, start);
    ring.publish();
    assert_eq!(ring.published.wrapping_sub(start), 2);
    assert_eq!((ring.entries[15], ring.entries[0]), ((12, 4097), (7, 4097)));
    println!("发布后 used.idx {}", ring.published);

    // 每组从同一份未检查的批次开始，第二次检查时没有新增记录。
    for event in [65534, 65535, 0, 1] {
        let mut batch = ring.clone();
        let first = batch.prepare_kick(event);
        let second = batch.prepare_kick(event);
        println!("used_event {event:5}  第一次 {first:5}  第二次 {second}");
        assert_eq!(first, event == 65535 || event == 0);
        assert!(!second);
    }
}
