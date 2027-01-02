// 两个工作区，一条分支。单线程控制交错，只用标准库。
// rustc --edition=2021 workspace.rs -o workspace
// ./workspace
// 这是内存教学模型，程序结束即丢弃所有修改，不访问本机的 LayerFS。

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

type Name = &'static str;
type Value = &'static str;
type Tree = BTreeMap<Name, Value>;
type Patch = BTreeMap<Name, Option<Value>>;
// 这个小世界只有三个文件，每个值代表一个文件的全部字节。
const FILES: [Name; 3] = ["limit", "note", "region"];

#[derive(Debug)]
struct Revision {
    id: u64,
    tree: Tree,
}

type Head = Arc<Revision>;
struct Branch(Mutex<Head>);

#[derive(Debug)]
enum Stop {
    Conflict,
    HeadMoved,
    LiveConflict,
}

impl Branch {
    fn head(&self) -> Head {
        self.0.lock().unwrap().clone()
    }

    fn advance(&self, seen: &Head, tree: Tree) -> Result<Head, Stop> {
        let mut head = self.0.lock().unwrap();
        if head.id != seen.id {
            return Err(Stop::HeadMoved);
        }
        let next = Arc::new(Revision { id: head.id + 1, tree });
        *head = next.clone();
        Ok(next)
    }
}

#[derive(Debug)]
struct Workspace {
    base: Head,
    edits: Patch,
}

struct Captured {
    frozen: Workspace,
    late: Patch,
}

struct Prepared {
    input: Captured,
    seen: Head,
    merged: Tree,
}

struct Published {
    accepted: Head,
    late: Patch,
}

// 这里只有确定未发布的错误，归还仍有编辑的工作区。
type Step<T> = Result<T, (Stop, Workspace)>;

impl Workspace {
    fn read(&self, name: Name) -> Option<Value> {
        match self.edits.get(name) {
            Some(value) => *value,
            None => self.base.tree.get(name).copied(),
        }
    }

    fn capture(self) -> Captured {
        Captured { frozen: self, late: Patch::new() }
    }
}

impl Captured {
    fn fold(self, reason: Stop) -> (Stop, Workspace) {
        let mut ws = self.frozen;
        for (name, value) in self.late {
            ws.edits.insert(name, value);
        }
        (reason, ws)
    }

    fn prepare(self, branch: &Branch) -> Step<Prepared> {
        let seen = branch.head();
        let mut merged = seen.tree.clone();
        for name in FILES {
            let base = self.frozen.base.tree.get(name).copied();
            let ours = self.frozen.read(name);
            let theirs = seen.tree.get(name).copied();

            if ours == base || ours == theirs {
                continue;
            }
            if theirs != base {
                return Err(self.fold(Stop::Conflict));
            }
            match ours {
                Some(v) => { merged.insert(name, v); }
                None => { merged.remove(name); }
            }
        }
        Ok(Prepared { input: self, seen, merged })
    }
}

impl Prepared {
    fn publish(self, branch: &Branch) -> Step<Published> {
        let Self { input, seen, merged } = self;
        let overlap = input.late.keys().any(|&name| {
            input.frozen.read(name) != merged.get(name).copied()
        });
        if overlap {
            return Err(input.fold(Stop::LiveConflict));
        }
        match branch.advance(&seen, merged) {
            Ok(accepted) => Ok(Published { accepted, late: input.late }),
            Err(reason) => Err(input.fold(reason)),
        }
    }
}

impl Published {
    fn install(self) -> Workspace {
        Workspace { base: self.accepted, edits: self.late }
    }
}

// 对手也走同一条路径。剧本只在 Alice 的两个动作之间安排它完整提交。
fn other(branch: &Branch, base: Head, name: Name, value: Value) {
    let ws = Workspace { base, edits: Patch::from([(name, Some(value))]) };
    let receipt = ws.capture().prepare(branch).and_then(|p| p.publish(branch)).unwrap();
    let _local = receipt.install();
}

fn show(read: impl Fn(Name) -> Option<Value>) -> String {
    FILES.map(|name| read(name).unwrap_or("-")).join(" ")
}

fn run(case: &str) {
    let start = Arc::new(Revision {
        id: 0,
        tree: Tree::from([("limit", "10"), ("note", "old"), ("region", "cn")]),
    });
    let branch = Branch(Mutex::new(start.clone()));
    let bob = || other(&branch, start.clone(), "region", "us");
    let alice = Workspace {
        base: start.clone(),
        edits: Patch::from([("limit", Some("12")), ("note", None)]),
    };
    let mut c = alice.capture();
    c.late.insert("limit", Some("14"));

    // 时刻一。Alice 还没观察准备合并的分支头。
    match case {
        "early" | "overlap" => bob(),
        "conflict" => other(&branch, start.clone(), "limit", "8"),
        _ => {}
    }
    let attempt = c.prepare(&branch).and_then(|mut p| {
        // 时刻二。候选已算好，分支还没有接受它。
        match case {
            "race" => bob(),
            "aba" => {
                bob();
                other(&branch, branch.head(), "region", "cn");
            }
            "overlap" => { p.input.late.insert("region", Some("eu")); }
            _ => {}
        }
        p.publish(&branch)
    });

    let (status, local) = match attempt {
        Ok(receipt) => {
            // 时刻三。Alice 已经发布，尚未安装。
            if case == "late" {
                bob();
            }
            ("Ok".to_string(), receipt.install())
        }
        Err((reason, ws)) => (format!("{reason:?}"), ws),
    };

    let now = branch.head();
    let remote_files = show(|name| now.tree.get(name).copied());
    let local_files = show(|name| local.read(name));
    println!("{case:8} {status:12}  H{} [{remote_files}]  H{} + edits [{local_files}]",
             now.id, local.base.id);
}

fn main() {
    println!("case     Alice         branch          Alice's base + edits");
    for case in ["early", "race", "late", "overlap", "conflict", "aba"] {
        run(case);
    }
}
