#![cfg(unix)]

use hyper_keeper::{protocol::*, wire};
use std::{
    collections::BTreeMap,
    fs, io,
    os::{
        fd::AsRawFd,
        unix::{net::UnixStream, process::CommandExt},
    },
    process::{Child, Command, Stdio},
    time::Duration,
};

fn n(value: u64) -> Counter {
    Counter::try_from(value).unwrap()
}
fn call(stream: &mut UnixStream, mut request: Request) -> Reply {
    wire::encode(&mut *stream, &mut request).unwrap();
    wire::decode(&mut *stream).unwrap().unwrap()
}
struct Running {
    child: Child,
    root: std::path::PathBuf,
    descriptor: Descriptor,
}
impl Drop for Running {
    fn drop(&mut self) {
        let running = self.child.try_wait().is_ok_and(|exit| exit.is_none());
        if let (true, Some(agent)) = (running, &self.descriptor.child) {
            // A test panic must still stop the process group it launched.
            unsafe { libc::kill(-(agent.pgid.unwrap() as i32), libc::SIGKILL) };
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.root);
    }
}
fn start_with(program: &str, args: &[&str]) -> Running {
    start_with_fd(program, args, None)
}
fn start_with_fd(program: &str, args: &[&str], inherited: Option<i32>) -> Running {
    start_config(program, args, inherited, false)
}
fn start_config(program: &str, args: &[&str], inherited: Option<i32>, tools: bool) -> Running {
    start_config_with_env(program, args, inherited, tools, BTreeMap::new())
}
fn start_config_with_env(
    program: &str,
    args: &[&str],
    inherited: Option<i32>,
    tools: bool,
    env: BTreeMap<String, String>,
) -> Running {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let root = std::env::temp_dir().join(format!(
        "hkeeper-test-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    fs::create_dir(&root).unwrap();
    let (mut parent, child_socket) = UnixStream::pair().unwrap();
    parent
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let fd = child_socket.as_raw_fd();
    let mut command = Command::new(env!("CARGO_BIN_EXE_hyper-keeper"));
    command
        .arg("--bootstrap-fd")
        .arg(fd.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    unsafe {
        command.pre_exec(move || {
            if let Some(other) = inherited {
                if libc::fcntl(other, libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command.spawn().unwrap();
    drop(child_socket);
    let mut input = SpawnInput {
        format_version: SPAWN_FORMAT_VERSION,
        launch: LaunchSpec {
            command: program.into(),
            args: args.iter().map(|v| (*v).to_string()).collect(),
            env,
            cwd: root.to_string_lossy().into(),
            channels: vec![ChannelSpec::Stdio { id: "stdio".into() }],
        },
        incarnation: "case".into(),
        session_directory: root.to_string_lossy().into(),
        socket_root: root.to_string_lossy().into(),
        diagnostic_log: root.join("diagnostic.log").to_string_lossy().into(),
        record_cap_bytes: None,
    };
    if tools {
        input.launch.channels.push(ChannelSpec::UnixListen {
            id: "tools".into(),
            path: root.join("tools.sock").to_string_lossy().into(),
        });
    }
    wire::encode(&mut parent, &mut input).unwrap();
    let result: SpawnResult = wire::decode(&mut parent).unwrap().unwrap();
    let SpawnResult::Ready { descriptor } = result else {
        panic!("bootstrap failed: {result:?}")
    };
    Running {
        child,
        root,
        descriptor,
    }
}

#[test]
fn bootstrap_starts_an_agent_with_a_200_kb_environment_value() {
    let proof = "agent-environment.txt";
    let value = "x".repeat(200_000);
    let mut env = BTreeMap::from([("HYPER_PROOF".into(), proof.into())]);
    for index in 0..10 {
        env.insert(
            format!("HYPER_LARGE_{index}"),
            value[index * 20_000..(index + 1) * 20_000].into(),
        );
    }
    let joined = (0..10)
        .map(|index| format!("\"$HYPER_LARGE_{index}\""))
        .collect::<String>();
    let script = format!("printf %s {joined} > \"$HYPER_PROOF\"; sleep 5");
    let run = start_config_with_env(
        "/bin/sh",
        &["-c", &script],
        None,
        false,
        env,
    );
    let proof = run.root.join(proof);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    // The shell creates the file before printf fills it, so an early read can
    // see it empty or partly written. Wait for the whole value.
    let contents = loop {
        let contents = fs::read_to_string(&proof).unwrap_or_default();
        if contents.len() >= value.len() || std::time::Instant::now() >= deadline {
            break contents;
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(contents, value, "agent did not write its whole environment");
    drop(run);
}
fn connect(run: &Running) -> UnixStream {
    let stream = UnixStream::connect(&run.descriptor.socket_path).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream
}
#[test]
fn cat_echo_watch_ack_stop_and_lease_fencing() {
    let mut run = start_with("/bin/cat", &[]);
    assert_eq!(
        unsafe { libc::getsid(run.child.id() as i32) },
        run.child.id() as i32
    );
    let mut control = connect(&run);
    assert!(matches!(
        call(&mut control, Request::Identify),
        Reply::Identity { .. }
    ));
    assert_eq!(
        call(
            &mut control,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    let mut other = connect(&run);
    assert!(matches!(
        call(&mut other, Request::Identify),
        Reply::Identity { .. }
    ));
    let denied = call(
        &mut other,
        Request::Write {
            epoch: n(1),
            connection: "stdio#0".into(),
            op_id: "bad".into(),
            bytes: b"no".to_vec(),
        },
    );
    assert!(matches!(
        denied,
        Reply::Refused {
            refusal: Refusal::LeaseRequired
        }
    ));
    let mut watcher = connect(&run);
    wire::encode(&mut watcher, &mut Request::Watch { from: n(0) }).unwrap();
    let receipt = call(
        &mut control,
        Request::Write {
            epoch: n(1),
            connection: "stdio#0".into(),
            op_id: "write".into(),
            bytes: b"{\"kind\":\"prompt\"}\n".to_vec(),
        },
    );
    assert!(matches!(receipt, Reply::Receipt { .. }));
    let mut echo = false;
    let mut done = false;
    let mut durable = None;
    while !echo || !done {
        let r: Reply = wire::decode(&mut watcher).unwrap().unwrap();
        match r {
            Reply::Watch {
                item:
                    WatchItem::Entry {
                        entry:
                            Entry::Bytes {
                                dir: Direction::In,
                                connection,
                                bytes,
                                ..
                            },
                    },
            } if connection == "stdio#0" => echo |= bytes == b"{\"kind\":\"prompt\"}\n",
            Reply::Watch {
                item:
                    WatchItem::Entry {
                        entry:
                            Entry::WriteOutcome {
                                outcome: WriteOutcome::Written,
                                ..
                            },
                    },
            } => done = true,
            Reply::Watch {
                item: WatchItem::Durable { seq, .. },
            } => durable = seq,
            _ => {}
        }
    }
    let identity = call(&mut control, Request::Identify);
    let Reply::Identity { identity } = identity else {
        panic!("identity")
    };
    let through = identity.durable_seq.or(durable).unwrap();
    assert_eq!(
        call(
            &mut control,
            Request::Ack {
                epoch: n(1),
                through,
                op_id_floor: n(0)
            }
        ),
        Reply::Ok
    );
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(10)
            }
        ),
        Reply::Ok
    );
    let status = run.child.wait().unwrap();
    assert!(status.success());
    let reader = hyper_keeper::record::RecordReader::open(run.root.join("record/case")).unwrap();
    let mut exited = false;
    reader
        .replay(n(u64::from(through) + 1), |entry| {
            if matches!(entry, Entry::Exit { .. }) {
                exited = true;
            }
            Ok(())
        })
        .unwrap();
    assert!(exited, "child exit must be durable before keeper exits");
}

#[test]
fn stop_kills_worker_and_its_child_group() {
    let mut run = start_with("/bin/sh", &["-c", "sleep 60 & echo $!; wait"]);
    let mut watcher = connect(&run);
    wire::encode(&mut watcher, &mut Request::Watch { from: n(0) }).unwrap();
    let pid = loop {
        let reply: Reply = wire::decode(&mut watcher).unwrap().unwrap();
        if let Reply::Watch {
            item:
                WatchItem::Entry {
                    entry:
                        Entry::Bytes {
                            dir: Direction::In,
                            connection,
                            bytes,
                            ..
                        },
                },
        } = reply
        {
            if connection == "stdio#0" {
                break String::from_utf8(bytes)
                    .unwrap()
                    .trim()
                    .parse::<i32>()
                    .unwrap();
            }
        }
    };
    let child = run.descriptor.child.as_ref().unwrap();
    assert_eq!(unsafe { libc::getpgid(pid) }, child.pgid.unwrap() as i32);
    let mut control = connect(&run);
    let _ = call(&mut control, Request::Identify);
    assert_eq!(
        call(
            &mut control,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(10)
            }
        ),
        Reply::Ok
    );
    assert!(run.child.wait().unwrap().success());
    for _ in 0..100 {
        if unsafe { libc::kill(pid, 0) } != 0 {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    unsafe {
        libc::kill(pid, libc::SIGKILL);
    }
    panic!("worker child survived group stop");
}
#[test]
fn release_leaves_the_same_agent_alive_for_the_next_host() {
    let mut run = start_with("/bin/cat", &[]);
    let child_pid = run.descriptor.child.as_ref().unwrap().pid;
    let mut control = connect(&run);
    let acquire = |control: &mut UnixStream, epoch| {
        let Reply::Identity { identity } = call(control, Request::Identify) else {
            panic!("missing identity");
        };
        assert_eq!(identity.child.unwrap().pid, child_pid);
        assert_eq!(
            call(
                control,
                Request::Acquire {
                    epoch: n(epoch),
                    protocol_version: PROTOCOL_VERSION
                }
            ),
            Reply::Ok
        );
    };
    acquire(&mut control, 1);
    assert_eq!(
        call(&mut control, Request::Release { epoch: n(1) }),
        Reply::Ok
    );
    drop(control);
    std::thread::sleep(Duration::from_millis(350));
    assert!(run.child.try_wait().unwrap().is_none());
    let mut control = connect(&run);
    acquire(&mut control, 2);
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(2),
                grace_ms: n(10)
            }
        ),
        Reply::Ok
    );
    assert!(run.child.wait().unwrap().success());
}

#[test]
fn stderr_is_recorded_separately() {
    let mut run = start_with("/bin/sh", &["-c", "printf diagnostic >&2; exec /bin/cat"]);
    let mut watch = connect(&run);
    wire::encode(&mut watch, &mut Request::Watch { from: n(0) }).unwrap();
    loop {
        let reply: Reply = wire::decode(&mut watch).unwrap().unwrap();
        if let Reply::Watch {
            item:
                WatchItem::Entry {
                    entry:
                        Entry::Bytes {
                            dir: Direction::In,
                            connection,
                            bytes,
                            ..
                        },
                },
        } = reply
        {
            if connection == "stderr#0" {
                assert_eq!(bytes, b"diagnostic");
                break;
            }
        }
    }
    let mut control = connect(&run);
    let _ = call(&mut control, Request::Identify);
    assert_eq!(
        call(
            &mut control,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(10)
            }
        ),
        Reply::Ok
    );
    assert!(run.child.wait().unwrap().success());
}

#[test]
fn missing_executable_returns_exec_failed() {
    let root = std::env::temp_dir().join(format!("hkeeper-exec-fail-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let (mut parent, child_socket) = UnixStream::pair().unwrap();
    parent
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let fd = child_socket.as_raw_fd();
    let mut command = Command::new(env!("CARGO_BIN_EXE_hyper-keeper"));
    command
        .arg("--bootstrap-fd")
        .arg(fd.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut keeper = command.spawn().unwrap();
    drop(child_socket);
    let mut input = SpawnInput {
        format_version: SPAWN_FORMAT_VERSION,
        launch: LaunchSpec {
            command: root.join("missing").to_string_lossy().into(),
            args: vec![],
            env: BTreeMap::new(),
            cwd: root.to_string_lossy().into(),
            channels: vec![ChannelSpec::Stdio { id: "stdio".into() }],
        },
        incarnation: "case".into(),
        session_directory: root.to_string_lossy().into(),
        socket_root: root.to_string_lossy().into(),
        diagnostic_log: root.join("diagnostic.log").to_string_lossy().into(),
        record_cap_bytes: None,
    };
    wire::encode(&mut parent, &mut input).unwrap();
    let result: SpawnResult = wire::decode(&mut parent).unwrap().unwrap();
    assert!(matches!(result, SpawnResult::ExecFailed { .. }));
    assert!(keeper.wait().unwrap().success());
    assert!(!root.join(DESCRIPTOR_FILE).exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn natural_exit_is_delivered_to_a_live_watcher() {
    let mut run = start_with("/bin/sh", &["-c", "sleep 0.2; printf done"]);
    let mut control = connect(&run);
    let _ = call(&mut control, Request::Identify);
    assert_eq!(
        call(
            &mut control,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    let mut watcher = connect(&run);
    wire::encode(&mut watcher, &mut Request::Watch { from: n(0) }).unwrap();
    let mut seen_stdout = false;
    loop {
        let reply: Reply = wire::decode(&mut watcher).unwrap().unwrap();
        match reply {
            Reply::Watch {
                item:
                    WatchItem::Entry {
                        entry:
                            Entry::Bytes {
                                dir: Direction::In,
                                connection,
                                bytes,
                                ..
                            },
                    },
            } if connection == "stdio#0" => seen_stdout |= bytes == b"done",
            Reply::Watch {
                item:
                    WatchItem::Entry {
                        entry: Entry::Exit { code, .. },
                    },
            } => {
                assert_eq!(code, Some(0));
                break;
            }
            _ => {}
        }
    }
    assert!(seen_stdout);
    assert!(matches!(
        call(
            &mut control,
            Request::Write {
                epoch: n(1),
                connection: "stdio#0".into(),
                op_id: "late".into(),
                bytes: b"late".to_vec()
            }
        ),
        Reply::Refused {
            refusal: Refusal::ChildExited
        }
    ));
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(0)
            }
        ),
        Reply::Ok
    );
    assert!(run.child.wait().unwrap().success());
}

#[test]
fn inherited_host_lock_is_not_held_by_keeper_or_agent() {
    const ISOLATED: &str = "HYPER_TEST_LOCK_ISOLATED";
    if std::env::var_os(ISOLATED).is_none() {
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "inherited_host_lock_is_not_held_by_keeper_or_agent",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(ISOLATED, "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "isolated lock check failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    use std::os::fd::AsRawFd;
    let path = std::env::temp_dir().join(format!("keeper-host-lock-{}", std::process::id()));
    let file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&path)
        .unwrap();
    assert_eq!(
        unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
        0
    );
    let mut run = start_with_fd("/bin/cat", &[], Some(file.as_raw_fd()));
    drop(file);
    let probe = fs::OpenOptions::new().write(true).open(&path).unwrap();
    let locked = unsafe { libc::flock(probe.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if locked != 0 {
        let holders = Command::new("/usr/sbin/lsof")
            .arg("-Fpcfn")
            .arg(&path)
            .output();
        panic!(
            "keeper pid {} agent pid {:?}; lock holders: {:?}",
            run.child.id(),
            run.descriptor.child.as_ref().map(|child| child.pid),
            holders.map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
        );
    }
    let mut control = connect(&run);
    let _ = call(&mut control, Request::Identify);
    assert_eq!(
        call(
            &mut control,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(100)
            }
        ),
        Reply::Ok
    );
    assert!(run.child.wait().unwrap().success());
    drop(probe);
    fs::remove_file(path).unwrap();
}

#[test]
fn background_stdout_does_not_delay_exit() {
    let mut run = start_with("/bin/sh", &["-c", "sleep 30 & exit 0"]);
    let mut control = connect(&run);
    let _ = call(&mut control, Request::Identify);
    assert_eq!(
        call(
            &mut control,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    let began = std::time::Instant::now();
    let mut watcher = connect(&run);
    wire::encode(&mut watcher, &mut Request::Watch { from: n(0) }).unwrap();
    loop {
        let reply: Reply = wire::decode(&mut watcher).unwrap().unwrap();
        if let Reply::Watch {
            item: WatchItem::Entry {
                entry: Entry::Exit { .. },
            },
        } = reply
        {
            break;
        }
    }
    assert!(began.elapsed() < Duration::from_secs(2));
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(100)
            }
        ),
        Reply::Ok
    );
    assert!(run.child.wait().unwrap().success());
}

#[test]
fn stop_returns_without_waiting_full_grace() {
    let mut run = start_with("/bin/cat", &[]);
    let mut control = connect(&run);
    let _ = call(&mut control, Request::Identify);
    assert_eq!(
        call(
            &mut control,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    let began = std::time::Instant::now();
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(3000)
            }
        ),
        Reply::Ok
    );
    assert!(began.elapsed() < Duration::from_secs(1));
    assert!(run.child.wait().unwrap().success());
}

#[test]
fn tool_connections_survive_host_replacement_and_reconnect() {
    use std::io::{Read, Write};
    let mut run = start_config("/bin/cat", &[], None, true);
    let mut old = connect(&run);
    assert!(matches!(
        call(&mut old, Request::Identify),
        Reply::Identity { .. }
    ));
    assert_eq!(
        call(
            &mut old,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    let mut first = UnixStream::connect(run.root.join("tools.sock")).unwrap();
    let mut second = UnixStream::connect(run.root.join("tools.sock")).unwrap();
    first
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    second
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    drop(old);
    first.write_all(b"call-one\n").unwrap();
    second.write_all(b"call-two\n").unwrap();
    let mut control = connect(&run);
    assert!(matches!(
        call(&mut control, Request::Identify),
        Reply::Identity { .. }
    ));
    assert_eq!(
        call(
            &mut control,
            Request::Acquire {
                epoch: n(2),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    let mut watch = connect(&run);
    wire::encode(&mut watch, &mut Request::Watch { from: n(0) }).unwrap();
    let mut found = std::collections::BTreeMap::new();
    while found.len() < 2 {
        if let Reply::Watch {
            item:
                WatchItem::Entry {
                    entry:
                        Entry::Bytes {
                            connection,
                            dir: Direction::In,
                            bytes,
                            ..
                        },
                },
        } = wire::decode::<_, Reply>(&mut watch).unwrap().unwrap()
        {
            if bytes == b"call-one\n" || bytes == b"call-two\n" {
                found.insert(bytes, connection);
            }
        }
    }
    let one = found.get(b"call-one\n".as_slice()).unwrap();
    let two = found.get(b"call-two\n".as_slice()).unwrap();
    assert_ne!(one, two);
    for (id, target, bytes) in [
        ("answer-one", one, b"reply-one\n".as_slice()),
        ("answer-two", two, b"reply-two\n".as_slice()),
    ] {
        let response = call(
            &mut control,
            Request::Write {
                epoch: n(2),
                connection: target.clone(),
                op_id: id.into(),
                bytes: bytes.into(),
            },
        );
        assert!(matches!(response, Reply::Receipt { .. }), "{response:?}");
    }
    let mut line = [0; 10];
    first.read_exact(&mut line).unwrap();
    assert_eq!(&line, b"reply-one\n");
    second.read_exact(&mut line).unwrap();
    assert_eq!(&line, b"reply-two\n");
    drop(first);
    let mut third = UnixStream::connect(run.root.join("tools.sock")).unwrap();
    third
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    third.write_all(b"reconnect\n").unwrap();
    let third_id = loop {
        if let Reply::Watch {
            item:
                WatchItem::Entry {
                    entry:
                        Entry::Bytes {
                            connection,
                            dir: Direction::In,
                            bytes,
                            ..
                        },
                },
        } = wire::decode::<_, Reply>(&mut watch).unwrap().unwrap()
        {
            if bytes == b"reconnect\n" {
                assert_ne!(&connection, one);
                assert_ne!(&connection, two);
                break connection;
            }
        }
    };
    assert!(matches!(
        call(
            &mut control,
            Request::Write {
                epoch: n(2),
                connection: third_id.clone(),
                op_id: "answer-three".into(),
                bytes: b"third\n".to_vec()
            }
        ),
        Reply::Receipt { .. }
    ));
    let mut answer = [0; 6];
    third.read_exact(&mut answer).unwrap();
    assert_eq!(&answer, b"third\n");
    drop(third);
    assert_eq!(
        call(
            &mut control,
            Request::Stop {
                epoch: n(2),
                grace_ms: n(100)
            }
        ),
        Reply::Ok
    );
    let _ = run.child.wait();
}

#[test]
fn closed_tool_connections_do_not_exhaust_identify() {
    use std::io::Write;
    let mut run = start_config("/bin/cat", &[], None, true);
    let mut watch = connect(&run);
    watch
        .set_read_timeout(Some(Duration::from_secs(120)))
        .unwrap();
    wire::encode(&mut watch, &mut Request::Watch { from: n(0) }).unwrap();
    for _ in 0..2000 {
        let mut stream = UnixStream::connect(run.root.join("tools.sock")).unwrap();
        stream.write_all(b"x").unwrap();
        let name = loop {
            if let Reply::Watch {
                item:
                    WatchItem::Entry {
                        entry:
                            Entry::Bytes {
                                connection,
                                dir: Direction::In,
                                bytes,
                                ..
                            },
                    },
            } = wire::decode::<_, Reply>(&mut watch).unwrap().unwrap()
            {
                if bytes == b"x" {
                    break connection;
                }
            }
        };
        drop(stream);
        loop {
            if let Reply::Watch {
                item:
                    WatchItem::Entry {
                        entry: Entry::ConnectionClosed { connection, .. },
                    },
            } = wire::decode::<_, Reply>(&mut watch).unwrap().unwrap()
            {
                if connection == name {
                    break;
                }
            }
        }
    }
    let mut host = connect(&run);
    let Reply::Identity { identity } = call(&mut host, Request::Identify) else {
        panic!("identify failed")
    };
    assert_eq!(identity.connections.len(), 2);
    assert_eq!(
        call(
            &mut host,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    assert_eq!(
        call(
            &mut host,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(100)
            }
        ),
        Reply::Ok
    );
    let _ = run.child.wait();
}

#[test]
fn tool_half_close_preserves_reply() {
    use std::{
        io::{Read, Write},
        net::Shutdown,
    };
    let mut run = start_config("/bin/cat", &[], None, true);
    let mut tool = UnixStream::connect(run.root.join("tools.sock")).unwrap();
    tool.set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    tool.write_all(b"request\n").unwrap();
    tool.shutdown(Shutdown::Write).unwrap();
    let mut watch = connect(&run);
    wire::encode(&mut watch, &mut Request::Watch { from: n(0) }).unwrap();
    let id = loop {
        if let Reply::Watch {
            item:
                WatchItem::Entry {
                    entry:
                        Entry::Bytes {
                            connection,
                            bytes,
                            dir: Direction::In,
                            ..
                        },
                },
        } = wire::decode::<_, Reply>(&mut watch).unwrap().unwrap()
        {
            if bytes == b"request\n" {
                break connection;
            }
        }
    };
    let mut host = connect(&run);
    assert!(matches!(
        call(&mut host, Request::Identify),
        Reply::Identity { .. }
    ));
    assert_eq!(
        call(
            &mut host,
            Request::Acquire {
                epoch: n(1),
                protocol_version: PROTOCOL_VERSION
            }
        ),
        Reply::Ok
    );
    assert!(matches!(
        call(
            &mut host,
            Request::Write {
                epoch: n(1),
                connection: id.clone(),
                op_id: "reply".into(),
                bytes: b"reply\n".to_vec()
            }
        ),
        Reply::Receipt { .. }
    ));
    let mut reply = [0; 6];
    tool.read_exact(&mut reply).unwrap();
    assert_eq!(&reply, b"reply\n");
    drop(tool);
    loop {
        if let Reply::Watch {
            item:
                WatchItem::Entry {
                    entry: Entry::ConnectionClosed { connection, .. },
                },
        } = wire::decode::<_, Reply>(&mut watch).unwrap().unwrap()
        {
            if connection == id {
                break;
            }
        }
    }
    assert_eq!(
        call(
            &mut host,
            Request::Stop {
                epoch: n(1),
                grace_ms: n(100)
            }
        ),
        Reply::Ok
    );
    let _ = run.child.wait();
}
