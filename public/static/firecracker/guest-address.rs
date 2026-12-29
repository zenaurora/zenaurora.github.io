//! Firecracker 第四课。使用 vm-memory 0.18.0，不调用 KVM。
//! 在 64 位进程里映射两段匿名内存，合计 4 GiB 虚拟地址空间，只访问少数字节。
use std::sync::Arc;
use vm_memory::{
    Bytes, GuestAddress as Gpa, GuestMemoryBackend, GuestMemoryError, GuestMemoryMmap,
    GuestMemoryRegion, GuestRegionMmap, MemoryRegionAddress,
};

const GIB: usize = 1 << 30;
const GAP: u64 = 0xc000_0000;
const HIGH: u64 = 0x1_0000_0000;
const END: u64 = 0x1_4000_0000;
const OFFSET: u64 = 0x10_0000;

fn probe(memory: &GuestMemoryMmap, gpa: u64) {
    let address = Gpa(gpa);
    let Some((region, offset)) = memory.to_region_addr(address) else {
        assert!(memory.get_host_address(address).is_err());
        println!("{gpa:#x}  无 RAM");
        return;
    };
    // 用整数比较虚拟地址，不解引用指针。
    let base = region.get_host_address(MemoryRegionAddress(0)).unwrap() as usize;
    let host = memory.get_host_address(address).unwrap() as usize;
    assert_eq!(host - base, offset.0 as usize);
    let name = if region.start_addr() == Gpa(0) {
        "A"
    } else {
        "B"
    };
    println!("{gpa:#x}  {name} + {:#x}", offset.0);
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 只复现本课 x86_64 的普通 DRAM 布局，未包含 Firecracker 的热插拔包装。
    let first = GuestMemoryMmap::<()>::from_ranges(&[(Gpa(0), 3 * GIB)])?;
    let high = GuestRegionMmap::from_range(Gpa(HIGH), GIB, None)?;
    let both = first.insert_region(Arc::new(high))?;

    // insert_region 产生新的区域表。原表看不到 B，两张表中的 A 共用同一个映射。
    assert_eq!(first.num_regions(), 1);
    assert_eq!(both.num_regions(), 2);
    assert!(!first.address_in_range(Gpa(HIGH)));
    assert!(both.address_in_range(Gpa(HIGH)));
    both.read_exact_volatile_from(Gpa(OFFSET), &mut b"A".as_slice(), 1)?;
    both.write_slice(b"B", Gpa(HIGH + OFFSET))?;
    assert_eq!(first.read_obj::<u8>(Gpa(OFFSET))?, b'A');
    assert_eq!(both.read_obj::<u8>(Gpa(HIGH + OFFSET))?, b'B');

    for addr in [
        OFFSET,
        GAP - 1,
        GAP,
        HIGH - 1,
        HIGH,
        HIGH + OFFSET,
        END - 1,
        END,
    ] {
        probe(&both, addr);
    }

    // 一次带长度的访问。第一个字节合法，第二个字节落入 MMIO 预留区。
    let last = Gpa(GAP - 1);
    assert!(both.check_range(last, 1));
    assert!(!both.check_range(last, 2));
    both.write_slice(b".", last)?;
    let mut input = b"XY".as_slice();
    let result = both.read_exact_volatile_from(last, &mut input, 2);
    assert!(matches!(
        result,
        Err(GuestMemoryError::PartialBuffer {
            expected: 2,
            completed: 1
        })
    ));
    assert_eq!(input, b"Y");
    let byte: u8 = both.read_obj(last)?;
    assert_eq!(byte, b'X');
    println!("写入 XY，完成 1/2，最后一个字节是 {}", char::from(byte));
    Ok(())
}
