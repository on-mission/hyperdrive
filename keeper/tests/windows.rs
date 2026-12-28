#![cfg(windows)]
//! Keeper on Windows, against the real binary: bootstrap over a pipe, the
//! record, input, tool pipes, stopping a whole tree, and outliving Keeper.
use hyper_keeper::{
    os::{self, Accepted, Acceptor, Listener, Lock},
    protocol::*,
    wire,
};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::WAIT_TIMEOUT,
    Storage::FileSystem::SYNCHRONIZE,
    System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION},
};

/// Wait for the next connection the acceptor hands over.
fn first_connection(acceptor: &mut Acceptor) -> Option<Accepted> {
    loop {
        let pass = acceptor.next(|| false).ok()?;
        if let Some(accepted) = pass.accepted.into_iter().next() {
            return Some(accepted);
        }
    }
}

fn n(value: u64) -> Counter {
    Counter::try_from(value).unwrap()
}

/// Run a blocking step on its own thread so a hang fails the test instead of the run.
fn within<T: Send + 'static>(step: impl FnOnce() -> T + Send + 'static) -> T {
    let (done, result) = mpsc::channel();
    thread::spawn(move || {
        let _ = done.send(step());
    });
    result
        .recv_timeout(Duration::from_secs(60))
        .expect("step did not finish in 60 seconds")
}

fn system32(program: &str) -> String {
    format!(
        r"{}\System32\{program}",
        std::env::var("SystemRoot").unwrap()
    )
}
fn cmd() -> String {
    system32("cmd.exe")
}
fn powershell() -> String {
    system32(r"WindowsPowerShell\v1.0\powershell.exe")
}

fn alive(pid: u32) -> bool {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) };
    !process.is_null() && unsafe { WaitForSingleObject(process, 0) } == WAIT_TIMEOUT
}
fn gone(pid: u32) -> bool {
    let end = Instant::now() + Duration::from_secs(20);
    while alive(pid) {
        if Instant::now() > end {
            return false;
        }
        thread::sleep(Duration::from_millis(50));
    }
    true
}

struct Running {
    keeper: Child,
    root: PathBuf,
    descriptor: Descriptor,
    address_root: String,
}
impl Drop for Running {
    fn drop(&mut self) {
        // A failed test must not leave the agent or Keeper behind.
        if let Some(agent) = &self.descriptor.child {
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &agent.pid.to_string()])
                .output();
        }
        let _ = self.keeper.kill();
        let _ = self.keeper.wait();
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn start(program: String, args: &[&str], tools: bool) -> Running {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let id = format!(
        "{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let root = std::env::temp_dir().join(format!("hkeeper-test-{id}"));
    fs::create_dir(&root).unwrap();
    let address_root = format!(r"\\.\pipe\hk-test-{id}-");
    let boot = format!("hk-test-{id}-boot");
    let (mut acceptor, _wake) = Acceptor::new(
        Listener::bind(&format!(r"\\.\pipe\{boot}")).unwrap(),
        vec![],
    )
    .unwrap();
    let keeper = Command::new(env!("CARGO_BIN_EXE_hyper-keeper"))
        .arg(os::BOOTSTRAP_FLAG)
        .arg(&boot)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut input = SpawnInput {
        format_version: SPAWN_FORMAT_VERSION,
        launch: LaunchSpec {
            command: program,
            args: args.iter().map(|v| (*v).to_string()).collect(),
            env: std::env::vars().collect::<BTreeMap<_, _>>(),
            cwd: root.to_string_lossy().into(),
            channels: vec![ChannelSpec::Stdio { id: "stdio".into() }],
        },
        incarnation: "case".into(),
        session_directory: root.to_string_lossy().into(),
        socket_root: address_root.clone(),
        diagnostic_log: root.join("diagnostic.log").to_string_lossy().into(),
        record_cap_bytes: None,
    };
    if tools {
        input.launch.channels.push(ChannelSpec::UnixListen {
            id: "tools".into(),
            path: format!("{address_root}tools"),
        });
    }
    let result: SpawnResult = within(move || {
        acceptor.start().unwrap();
        let Some(Accepted::Control(mut bootstrap)) = first_connection(&mut acceptor) else {
            panic!("Keeper never connected")
        };
        wire::encode(&mut bootstrap, &mut input).unwrap();
        wire::decode(&mut bootstrap).unwrap().unwrap()
    });
    let SpawnResult::Ready { descriptor } = result else {
        panic!("bootstrap failed: {result:?}")
    };
    Running {
        keeper,
        root,
        descriptor,
        address_root,
    }
}

/// Open a pipe as a client, waiting out the moment between two instances.
fn connect(address: &str) -> File {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        match OpenOptions::new().read(true).write(true).open(address) {
            Ok(pipe) => return pipe,
            Err(error) if Instant::now() < end && error.raw_os_error() == Some(231) => {
                thread::sleep(Duration::from_millis(20))
            }
            Err(error) => panic!("connect {address}: {error}"),
        }
    }
}
fn control(run: &Running) -> File {
    connect(&run.descriptor.socket_path)
}
fn call(pipe: &mut File, mut request: Request) -> Reply {
    wire::encode(&mut *pipe, &mut request).unwrap();
    wire::decode(&mut *pipe).unwrap().unwrap()
}
fn own(pipe: &mut File) -> Counter {
    assert!(matches!(
        call(pipe, Request::Identify),
        Reply::Identity { .. }
    ));
    let protocol_version = PROTOCOL_VERSION;
    assert_eq!(
        call(
            pipe,
            Request::Acquire {
                epoch: n(1),
                protocol_version
            }
        ),
        Reply::Ok
    );
    n(1)
}

/// Read the watch stream until the predicate has seen what it wanted, or the stream ends.
fn watch_until(run: &Running, mut seen: impl FnMut(&Entry) -> bool + Send + 'static) -> Vec<Entry> {
    let mut pipe = control(run);
    within(move || {
        wire::encode(&mut pipe, &mut Request::Watch { from: n(0) }).unwrap();
        let mut entries = Vec::new();
        while let Ok(Some(Reply::Watch { item })) = wire::decode::<_, Reply>(&mut pipe) {
            if let WatchItem::Entry { entry } = item {
                let done = seen(&entry);
                entries.push(entry);
                if done {
                    break;
                }
            }
        }
        entries
    })
}
fn incoming(entry: &Entry, on: &str, text: &str) -> bool {
    matches!(entry, Entry::Bytes { dir: Direction::In, connection, bytes, .. }
        if connection == on && String::from_utf8_lossy(bytes).contains(text))
}

const ECHO_LINES: &str =
    "while(($l=[Console]::In.ReadLine()) -ne $null){[Console]::Out.WriteLine($l);[Console]::Out.Flush()}";

#[test]
fn bootstrap_over_a_pipe_reports_windows_identities_and_no_process_group() {
    let run = start(cmd(), &["/c", "echo", "hi"], false);
    let child = run.descriptor.child.as_ref().unwrap();
    assert!(matches!(
        run.descriptor.keeper.started_at,
        ProcessStart::Windows { .. }
    ));
    assert!(matches!(child.started_at, ProcessStart::Windows { .. }));
    assert_eq!(child.pgid, None);
    assert_eq!(run.descriptor.keeper.pid, run.keeper.id());
    assert_ne!(child.pid, run.keeper.id());
}

#[test]
fn child_output_is_recorded_and_replayed_from_the_first_entry() {
    let run = start(cmd(), &["/c", "echo", "hello-record"], false);
    let entries = watch_until(&run, |entry| incoming(entry, "stdio#0", "hello-record"));
    let Some(Entry::ConnectionOpened { stamp, connection }) = entries.first() else {
        panic!("replay must begin with the first entry: {entries:?}")
    };
    assert_eq!((u64::from(stamp.seq), connection.as_str()), (0, "stdio#0"));
    assert!(entries
        .iter()
        .any(|e| incoming(e, "stdio#0", "hello-record")));
}

#[test]
fn input_through_control_reaches_the_child_and_is_written() {
    let run = start(powershell(), &["-NoProfile", "-Command", ECHO_LINES], false);
    let mut pipe = control(&run);
    let epoch = own(&mut pipe);
    let receipt = call(
        &mut pipe,
        Request::Write {
            epoch,
            connection: "stdio#0".into(),
            op_id: "w1".into(),
            bytes: b"through-stdin\r\n".to_vec(),
        },
    );
    assert!(matches!(receipt, Reply::Receipt { .. }));
    let entries = watch_until(&run, |e| incoming(e, "stdio#0", "through-stdin"));
    assert!(entries.iter().any(|e| matches!(
        e,
        Entry::WriteOutcome { op_id, outcome: WriteOutcome::Written, .. } if op_id == "w1"
    )));
    assert!(entries
        .iter()
        .any(|e| incoming(e, "stdio#0", "through-stdin")));
}

#[test]
fn two_tool_clients_on_one_pipe_are_recorded_as_separate_connections() {
    let run = start(system32("PING.EXE"), &["-n", "300", "127.0.0.1"], true);
    let address = format!("{}tools", run.address_root);
    let (mut first, mut second) = (connect(&address), connect(&address));
    io::Write::write_all(&mut first, b"from-one").unwrap();
    io::Write::write_all(&mut second, b"from-two").unwrap();
    let entries = watch_until(&run, {
        let mut seen = (false, false);
        move |entry| {
            seen.0 |= incoming(entry, "tools#1", "from-one");
            seen.1 |= incoming(entry, "tools#2", "from-two");
            seen.0 && seen.1
        }
    });
    let opened = |name: &str| {
        entries
            .iter()
            .any(|e| matches!(e, Entry::ConnectionOpened { connection, .. } if connection == name))
    };
    assert!(opened("tools#1") && opened("tools#2"));
}

#[test]
fn stop_ends_the_child_and_a_grandchild_it_started() {
    let script = "$p = Start-Process -FilePath ping -ArgumentList '-n','300','127.0.0.1' -PassThru -WindowStyle Hidden; [Console]::Out.WriteLine('grandchild=' + $p.Id); [Console]::Out.Flush(); Start-Sleep 300";
    let mut run = start(powershell(), &["-NoProfile", "-Command", script], false);
    let entries = watch_until(&run, |e| incoming(e, "stdio#0", "grandchild="));
    let text = entries
        .iter()
        .filter_map(|e| match e {
            Entry::Bytes { bytes, .. } => Some(String::from_utf8_lossy(bytes).into_owned()),
            _ => None,
        })
        .collect::<String>();
    let grandchild: u32 = text
        .split("grandchild=")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|pid| pid.parse().ok())
        .expect("grandchild pid");
    let child = run.descriptor.child.as_ref().unwrap().pid;
    assert!(alive(child) && alive(grandchild));
    let mut pipe = control(&run);
    let epoch = own(&mut pipe);
    assert_eq!(
        call(
            &mut pipe,
            Request::Stop {
                epoch,
                grace_ms: n(0)
            }
        ),
        Reply::Ok
    );
    assert!(gone(child), "the child must end");
    assert!(gone(grandchild), "the grandchild must end with it");
    within(move || {
        run.keeper.wait().unwrap();
        run
    });
}

#[test]
fn the_agent_keeps_running_when_keeper_is_killed() {
    let mut run = start(system32("PING.EXE"), &["-n", "300", "127.0.0.1"], false);
    let child = run.descriptor.child.as_ref().unwrap().pid;
    run.keeper.kill().unwrap();
    run.keeper.wait().unwrap();
    thread::sleep(Duration::from_secs(1));
    assert!(alive(child), "the agent must outlive its Keeper");
}

#[test]
fn a_second_writer_cannot_take_the_record_lock_while_keeper_holds_it() {
    let run = start(system32("PING.EXE"), &["-n", "300", "127.0.0.1"], false);
    let path = run
        .root
        .join(RECORD_DIRECTORY)
        .join("case")
        .join(WRITER_LOCK_FILE);
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .unwrap();
    let error = os::lock_file(&file, Lock::Exclusive).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
}

#[test]
fn bytes_written_before_a_close_are_all_read_before_the_end() {
    let name = format!(r"\\.\pipe\hk-test-{}-close", std::process::id());
    let (mut acceptor, _wake) = Acceptor::new(Listener::bind(&name).unwrap(), vec![]).unwrap();
    let client = connect(&name);
    acceptor.start().unwrap();
    let Some(Accepted::Control(mut server)) = first_connection(&mut acceptor) else {
        panic!("no client accepted")
    };
    let payload: Vec<u8> = (0..1 << 20).map(|i| (i % 251) as u8).collect();
    let sent = payload.clone();
    // The payload is far past the pipe's buffer, so the write is in flight
    // while the client sleeps; the close comes only once it has completed.
    let writer = thread::spawn(move || {
        io::Write::write_all(&mut server, &sent).unwrap();
        os::close(&server);
    });
    let received = within(move || {
        thread::sleep(Duration::from_millis(300));
        let mut client = client;
        let mut received = Vec::new();
        io::Read::read_to_end(&mut client, &mut received).unwrap();
        received
    });
    writer.join().unwrap();
    assert!(
        received == payload,
        "read {} of {} bytes",
        received.len(),
        payload.len()
    );
}

#[test]
fn a_client_that_leaves_before_the_accept_does_not_block_the_next_one() {
    let name = format!(r"\\.\pipe\hk-test-{}-early", std::process::id());
    let listener = Listener::bind(&name).unwrap();
    // The first client connects and leaves while nobody is accepting yet.
    drop(connect(&name));
    let (mut acceptor, _wake) = Acceptor::new(listener, vec![]).unwrap();
    acceptor.start().unwrap();
    let mut second = connect(&name);
    io::Write::write_all(&mut second, b"second").unwrap();
    let heard = within(move || loop {
        let Some(Accepted::Control(mut stream)) = first_connection(&mut acceptor) else {
            panic!("listener stopped")
        };
        let mut bytes = [0u8; 6];
        // The first client may be handed over too: it just reads as closed.
        if io::Read::read_exact(&mut stream, &mut bytes).is_ok() {
            return bytes;
        }
    });
    assert_eq!(&heard, b"second");
}

#[test]
fn control_is_served_within_two_passes_while_tool_connections_keep_arriving() {
    let root = format!(r"\\.\pipe\hk-test-{}-fair-", std::process::id());
    let (control, tools) = (format!("{root}control"), format!("{root}tools"));
    let (mut acceptor, _wake) = Acceptor::new(
        Listener::bind(&control).unwrap(),
        vec![("tools".into(), Listener::bind(&tools).unwrap())],
    )
    .unwrap();
    acceptor.start().unwrap();
    let _control_client = connect(&control);
    // Generous time for the control connection to reach the channel first.
    thread::sleep(Duration::from_millis(300));
    let stop = Arc::new(AtomicBool::new(false));
    let producer = {
        let (stop, tools) = (stop.clone(), tools.clone());
        thread::spawn(move || {
            let mut clients = Vec::new();
            while !stop.load(Ordering::Relaxed) {
                clients.push(connect(&tools));
            }
            clients
        })
    };
    let mut served_in = None;
    for pass_number in 1..=2 {
        let pass = acceptor.next(|| false).unwrap();
        if pass
            .accepted
            .iter()
            .any(|a| matches!(a, Accepted::Control(_)))
        {
            served_in = Some(pass_number);
            break;
        }
    }
    stop.store(true, Ordering::Relaxed);
    producer.join().unwrap();
    assert!(served_in.is_some(), "control waited behind the tool queue");
}

#[test]
fn retiring_a_listener_makes_its_name_vanish_even_with_a_client_still_connected() {
    // The client that sent Stop always reads the whole Ok: the reply is
    // written in full before the name is retired, and closing the stream
    // afterwards leaves what was written readable. The client reads only once
    // the Keeper has retired its names and exited.
    for _ in 0..5 {
        let mut run = start(system32("PING.EXE"), &["-n", "300", "127.0.0.1"], false);
        let mut pipe = control(&run);
        let epoch = own(&mut pipe);
        wire::encode(
            &mut pipe,
            &mut Request::Stop {
                epoch,
                grace_ms: n(0),
            },
        )
        .unwrap();
        let end = Instant::now() + Duration::from_secs(30);
        while run.keeper.try_wait().unwrap().is_none() {
            assert!(Instant::now() < end, "the Keeper did not exit after Stop");
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            wire::decode::<_, Reply>(&mut pipe).unwrap(),
            Some(Reply::Ok)
        );
    }
    for round in 0..5 {
        let name = format!(r"\\.\pipe\hk-test-{}-retire-{round}", std::process::id());
        let (mut acceptor, _wake) = Acceptor::new(Listener::bind(&name).unwrap(), vec![]).unwrap();
        acceptor.start().unwrap();
        let mut held = connect(&name);
        let Some(Accepted::Control(mut served)) = first_connection(&mut acceptor) else {
            panic!("no client accepted")
        };
        // What a control thread does with a reply: write all of it, then read
        // until the connection ends and let go.
        let reply: Vec<u8> = (0..6000).map(|i| (i % 251) as u8).collect();
        let (written, written_rx) = mpsc::channel();
        let serving = {
            let reply = reply.clone();
            thread::spawn(move || {
                io::Write::write_all(&mut served, &reply).unwrap();
                written.send(()).unwrap();
                let mut byte = [0u8; 1];
                let _ = io::Read::read(&mut served, &mut byte);
            })
        };
        within(move || written_rx.recv().unwrap());
        // The reply is written in full; the name is retired at once.
        os::remove_listen_address(&name);
        // The connected client still reads every byte, then the end; and the
        // name stops answering, as an unlinked Unix socket does: a late client
        // finds no pipe, never one that accepts and drops it.
        let received = within(move || {
            let mut received = Vec::new();
            io::Read::read_to_end(&mut held, &mut received).unwrap();
            received
        });
        assert!(
            received == reply,
            "read {} of {} bytes",
            received.len(),
            reply.len()
        );
        within(move || serving.join().unwrap());
        // Everything that held the name is gone, so the first open finds no pipe.
        let late = OpenOptions::new().read(true).write(true).open(&name);
        assert_eq!(
            late.map_err(|error| error.raw_os_error()).err(),
            Some(Some(2))
        );
    }
}

#[test]
fn retiring_an_idle_listener_leaves_no_name_when_it_returns() {
    let name = format!(r"\\.\pipe\hk-test-{}-idle", std::process::id());
    let (mut acceptor, _wake) = Acceptor::new(Listener::bind(&name).unwrap(), vec![]).unwrap();
    acceptor.start().unwrap();
    // No client is connected: the listener has an idle instance, possibly
    // still pending in its first connect. Once retire returns, the first open
    // finds no pipe, with this process (the listener's owner) still alive.
    os::remove_listen_address(&name);
    let late = OpenOptions::new().read(true).write(true).open(&name);
    assert_eq!(
        late.map_err(|error| error.raw_os_error()).err(),
        Some(Some(2))
    );
}
