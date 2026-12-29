//! Firecracker 第三课，Linux / macOS。只用标准库，读写临时文件。
//! OLD 和 NEW 是文件内容标记。这里没有解析内核镜像，也没有启动 KVM。
//! rustc --edition 2021 boot-source.rs -o boot-source && ./boot-source

use std::fs::{self, File};
use std::io::{self, Read, Seek};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

// 对应 BootSource 中可以回报的路径和实际用于加载的句柄。
struct Source {
    path: PathBuf,
    kernel: File,
    _initrd: Option<File>,
}

impl Source {
    fn prepare(path: &Path, initrd: Option<&Path>) -> io::Result<Self> {
        let kernel = File::open(path)?;
        let initrd = match initrd {
            Some(p) => Some(File::open(p)?),
            None => None,
        };
        Ok(Self {
            path: path.to_owned(),
            kernel,
            _initrd: initrd,
        })
    }

    fn replace(&mut self, path: &Path, initrd: Option<&Path>) -> io::Result<()> {
        // 右侧的 ? 会在赋值前返回。只考察这一处资源，不模拟整个控制器。
        *self = Self::prepare(path, initrd)?;
        Ok(())
    }

    fn read_marker(&self) -> io::Result<String> {
        let mut reader = self.kernel.try_clone()?;
        reader.rewind()?;
        let mut marker = String::new();
        reader.read_to_string(&mut marker)?;
        Ok(marker)
    }
}

// 在同一个临时目录里，用设备号和 inode 号辨认两个同时打开的普通文件。
fn identity(file: &File) -> io::Result<(u64, u64)> {
    let m = file.metadata()?;
    Ok((m.dev(), m.ino()))
}

fn run(dir: &Path) -> io::Result<()> {
    let kernel = dir.join("kernel");
    let next = dir.join("next");
    let missing = dir.join("missing-initrd");
    println!("更新 重配 路径 句柄 读到");
    for change in ["改名", "原地"] {
        for retry in ["跳过", "成功", "失败"] {
            fs::write(&kernel, "OLD")?;
            let mut source = Source::prepare(&kernel, None)?;
            let original = identity(&source.kernel)?;
            if change == "改名" {
                fs::write(&next, "NEW")?;
                fs::rename(&next, &kernel)?;
            } else {
                fs::write(&kernel, "NEW")?;
            }

            match retry {
                "成功" => source.replace(&kernel, None)?,
                "失败" => {
                    let err = source.replace(&kernel, Some(&missing)).unwrap_err();
                    assert_eq!(err.kind(), io::ErrorKind::NotFound);
                }
                _ => (),
            }

            let label = |id| if id == original { "A" } else { "B" };
            let current = label(identity(&File::open(&source.path)?)?);
            let held = label(identity(&source.kernel)?);
            let marker = source.read_marker()?;
            assert_eq!(current, if change == "改名" { "B" } else { "A" });
            assert_eq!(held, if retry == "成功" { current } else { "A" });
            assert_eq!(marker, if current == held { "NEW" } else { "OLD" });
            println!("{change} {retry}  {current}    {held}   {marker}");
        }
    }
    Ok(())
}

fn main() -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    let dir = std::env::temp_dir().join(format!("fc-boot-source-{}", std::process::id()));
    // 只在自己新建的私有目录内写文件，重名时直接报错。
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let result = run(&dir);
    fs::remove_dir_all(&dir)?;
    result
}
