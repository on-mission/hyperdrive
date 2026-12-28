//! Normal-path keeper server. Agent bytes are opaque to this module.
use crate::{
    lease::Leases,
    os::{self, Accepted, Acceptor, Group, Listener, Stream, Waker},
    protocol::*,
    record::{Admission, Record, ReplayCursor},
    spawn::validate_spawn,
    wire,
};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::Path,
    process::{ChildStdin, Command, Stdio},
    sync::{mpsc, Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

fn count(n: u64) -> Counter {
    Counter::try_from(n).expect("counter fits")
}
fn now() -> u64 {
    os::now_ms()
}
fn wall() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
struct State {
    record: Record,
    leases: Leases,
    owner: Option<(u64, Counter)>,
    ended: bool,
    stopping: bool,
    shutting_down: bool,
    child: ChildIdentity,
    keeper: ProcessIdentity,
    incarnation: String,
    cap: Option<Counter>,
    input_open: bool,
    queued: u32,
    tools: BTreeMap<String, ToolConnection>,
}
struct ToolConnection {
    sender: mpsc::Sender<Input>,
    state: ConnectionState,
    queued: u32,
}
fn prune_tool(state: &mut State, name: &str) {
    if state
        .tools
        .get(name)
        .is_some_and(|tool| !matches!(tool.state, ConnectionState::Open) && tool.queued == 0)
    {
        state.tools.remove(name);
    }
}
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    stdin: mpsc::Sender<Input>,
    diagnostic: Mutex<File>,
    wake: Waker,
    group: Group,
}
impl Shared {
    fn wake_loop(&self) {
        self.wake.wake();
    }
}
enum Input {
    Bytes {
        id: String,
        seq: Seq,
        bytes: Vec<u8>,
    },
    Close,
}
fn stamp(record: &Record) -> Stamp {
    Stamp {
        seq: record.next_seq(),
        format_version: RECORD_FORMAT_VERSION,
        wall_ms: count(wall()),
        mono_ms: count(now()),
    }
}
fn append(shared: &Shared, make: impl FnOnce(Stamp) -> Entry) -> io::Result<()> {
    let mut s = shared.state.lock().unwrap();
    if s.ended {
        return Ok(());
    }
    let mut e = make(stamp(&s.record));
    s.record.append(&mut e)?;
    s.record.sync()?;
    shared.changed.notify_all();
    Ok(())
}
fn identity(s: &State) -> Identity {
    Identity {
        protocol_version: PROTOCOL_VERSION,
        keeper_version: env!("CARGO_PKG_VERSION").into(),
        incarnation: s.incarnation.clone(),
        keeper: s.keeper.clone(),
        child: (!s.ended).then(|| s.child.clone()),
        clock: os::CLOCK,
        first_seq: s.record.first_seq(),
        durable_seq: s.record.durable_seq(),
        mono_now_ms: count(now()),
        max_epoch_seen: s.record.max_epoch_seen(),
        writer_epoch: s.owner.map(|(_, epoch)| epoch),
        connections: [
            vec![
                Connection {
                    id: "stdio#0".into(),
                    state: if s.input_open {
                        ConnectionState::Open
                    } else {
                        ConnectionState::Closed
                    },
                    queued: s.queued,
                },
                Connection {
                    id: "stderr#0".into(),
                    state: ConnectionState::Open,
                    queued: 0,
                },
            ],
            s.tools
                .iter()
                .map(|(id, tool)| Connection {
                    id: id.clone(),
                    state: tool.state.clone(),
                    queued: tool.queued,
                })
                .collect(),
        ]
        .concat(),
        max_message_bytes: MAX_MESSAGE_BYTES as u32,
        record_bytes: count(s.record.record_bytes()),
        record_cap_bytes: s.cap,
        stall_reason: None,
    }
}
fn send(stream: &mut Stream, mut reply: Reply) -> io::Result<()> {
    wire::encode(stream, &mut reply)
}
fn watch(mut stream: Stream, shared: Arc<Shared>, from: Seq) -> io::Result<()> {
    let mut cursor = ReplayCursor::new(from);
    let mut previous = None;
    loop {
        let (reader, durable, done, first) = {
            let mut s = shared.state.lock().unwrap();
            loop {
                let durable = s.record.durable_seq();
                if cursor.next_seq() < s.record.first_seq()
                    || durable.is_some_and(|d| cursor.next_seq() <= d)
                    || previous != Some(durable)
                    || s.ended
                {
                    break;
                }
                s = shared.changed.wait(s).unwrap();
            }
            (
                s.record.reader(),
                s.record.durable_seq(),
                s.ended,
                s.record.first_seq(),
            )
        };
        if cursor.next_seq() < first {
            return send(
                &mut stream,
                Reply::Watch {
                    item: WatchItem::Gap { first_seq: first },
                },
            );
        }
        let entries = match reader.read_batch(&mut cursor, 128, 1024 * 1024) {
            Ok(entries) => entries,
            Err(error) => {
                if let Some(gap) = error
                    .get_ref()
                    .and_then(|e| e.downcast_ref::<crate::record::Reclaimed>())
                {
                    return send(
                        &mut stream,
                        Reply::Watch {
                            item: WatchItem::Gap {
                                first_seq: gap.first_seq,
                            },
                        },
                    );
                }
                return Err(error);
            }
        };
        for entry in entries {
            send(
                &mut stream,
                Reply::Watch {
                    item: WatchItem::Entry { entry },
                },
            )?;
        }
        // A marker must follow every entry covered by it, including across batches.
        if durable.is_none_or(|d| cursor.next_seq() > d) && previous != Some(durable) {
            send(
                &mut stream,
                Reply::Watch {
                    item: WatchItem::Durable {
                        seq: durable,
                        mono_now_ms: count(now()),
                    },
                },
            )?;
            previous = Some(durable);
        }
        if done && durable.is_none_or(|d| cursor.next_seq() > d) {
            return Ok(());
        }
    }
}

fn control(stream: Stream, shared: Arc<Shared>, connection: u64) -> io::Result<()> {
    let result = control_loop(stream, shared.clone(), connection);
    let mut state = shared.state.lock().unwrap();
    if state.owner.is_some_and(|(id, _)| id == connection) {
        state.leases.disconnect(connection);
        state.owner = None;
    }
    result
}
fn control_loop(mut stream: Stream, shared: Arc<Shared>, connection: u64) -> io::Result<()> {
    let mut identified = false;
    while let Some(request) = wire::decode::<_, Request>(&mut stream)? {
        if let Request::Watch { from } = request {
            return watch(stream, shared, from);
        }
        let mut s = shared.state.lock().unwrap();
        let response = match &request {
            Request::Identify => {
                identified = true;
                Reply::Identity {
                    identity: Box::new(identity(&s)),
                }
            }
            Request::Acquire {
                epoch,
                protocol_version,
            } => {
                let mut leases = std::mem::replace(&mut s.leases, Leases::new(Counter::default()));
                let result =
                    leases.acquire(connection, identified, *protocol_version, *epoch, |v| {
                        s.record
                            .persist_epoch(v)
                            .map(|x| x.map_err(|_| io::Error::other("epoch refused")))
                            .and_then(|x| x)
                    });
                s.leases = leases;
                match result? {
                    Ok(()) => {
                        s.owner = Some((connection, *epoch));
                        Reply::Ok
                    }
                    Err(refusal) => Reply::Refused { refusal },
                }
            }
            _ => match s.leases.authorize(connection, &request) {
                Err(refusal) => Reply::Refused { refusal },
                Ok(()) => match request {
                    Request::Release { .. } => {
                        s.leases.disconnect(connection);
                        s.owner = None;
                        Reply::Ok
                    }
                    Request::Write {
                        connection: target,
                        op_id,
                        bytes,
                        ..
                    } => {
                        if target != "stdio#0" && !s.tools.contains_key(&target) {
                            Reply::Refused {
                                refusal: Refusal::NoSuchConnection,
                            }
                        } else if s.ended {
                            Reply::Refused {
                                refusal: Refusal::ChildExited,
                            }
                        } else if (target == "stdio#0" && !s.input_open)
                            || (target != "stdio#0"
                                && !matches!(s.tools[&target].state, ConnectionState::Open))
                        {
                            Reply::Refused {
                                refusal: Refusal::ConnectionClosed,
                            }
                        } else {
                            let mut entry = Entry::Bytes {
                                stamp: stamp(&s.record),
                                connection: target.clone(),
                                dir: Direction::Out,
                                op_id: Some(op_id.clone()),
                                bytes: bytes.clone(),
                            };
                            match s.record.admit_write(&mut entry)? {
                                Err(refusal) => Reply::Refused { refusal },
                                Ok(Admission::Accepted(receipt)) => {
                                    let sender = if target == "stdio#0" {
                                        s.queued += 1;
                                        shared.stdin.clone()
                                    } else {
                                        let tool = s.tools.get_mut(&target).unwrap();
                                        tool.queued += 1;
                                        tool.sender.clone()
                                    };
                                    sender
                                        .send(Input::Bytes {
                                            id: op_id,
                                            seq: receipt.seq,
                                            bytes,
                                        })
                                        .map_err(|_| io::Error::other("stdin closed"))?;
                                    shared.changed.notify_all();
                                    Reply::Receipt { receipt }
                                }
                                Ok(Admission::Existing(receipt)) => Reply::Receipt { receipt },
                                Ok(Admission::Unknown { .. }) => {
                                    return Err(io::Error::other("unknown previous write"))
                                }
                            }
                        }
                    }
                    Request::Note { op_id, bytes, .. } => {
                        let mut entry = Entry::Note {
                            stamp: stamp(&s.record),
                            op_id,
                            bytes,
                        };
                        match s.record.admit_note(&mut entry)? {
                            Ok(seq) => {
                                shared.changed.notify_all();
                                Reply::Noted { seq }
                            }
                            Err(refusal) => Reply::Refused { refusal },
                        }
                    }
                    Request::Ack {
                        through,
                        op_id_floor,
                        ..
                    } => match s.record.ack(through, op_id_floor)? {
                        Ok(()) => {
                            shared.changed.notify_all();
                            Reply::Ok
                        }
                        Err(refusal) => Reply::Refused { refusal },
                    },
                    Request::Stop { grace_ms, .. } => {
                        s.stopping = true;
                        s.shutting_down = true;
                        drop(s);
                        let terminated = shared
                            .group
                            .terminate(Duration::from_millis(u64::from(grace_ms)));
                        if let Err(error) = terminated {
                            // Never acknowledge a stop that did not happen: the
                            // host sees the connection fail, and may try again.
                            let mut state = shared.state.lock().unwrap();
                            state.stopping = false;
                            state.shutting_down = false;
                            return Err(error);
                        }
                        let _ = send(&mut stream, Reply::Ok);
                        let mut state = shared.state.lock().unwrap();
                        state.stopping = false;
                        shared.wake_loop();
                        return Ok(());
                    }
                    _ => Reply::Refused {
                        refusal: Refusal::NoSuchConnection,
                    },
                },
            },
        };
        drop(s);
        send(&mut stream, response)?;
    }
    Ok(())
}
trait InputWriter: Write {
    fn close_output(&mut self);
}
impl InputWriter for ChildStdin {
    fn close_output(&mut self) {}
}
impl InputWriter for Stream {
    fn close_output(&mut self) {
        os::close(self);
    }
}
fn writer<W: InputWriter>(
    shared: Arc<Shared>,
    mut stdin: W,
    rx: mpsc::Receiver<Input>,
    name: String,
) {
    for input in rx {
        match input {
            Input::Close => {
                break;
            }
            Input::Bytes { id, seq, bytes } => {
                let mut sent = 0;
                while sent < bytes.len() {
                    match stdin.write(&bytes[sent..]) {
                        Ok(0) => break,
                        Ok(n) => sent += n,
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                let outcome = if sent == bytes.len() {
                    WriteOutcome::Written
                } else if sent == 0 {
                    WriteOutcome::NotWritten
                } else {
                    WriteOutcome::Partial
                };
                let mut s = shared.state.lock().unwrap();
                let mut e = Entry::WriteOutcome {
                    stamp: stamp(&s.record),
                    op_id: id,
                    attempt_seq: seq,
                    outcome: outcome.clone(),
                };
                let _ = s.record.finish_write(&mut e);
                if name == "stdio#0" {
                    s.queued = s.queued.saturating_sub(1);
                } else if let Some(tool) = s.tools.get_mut(&name) {
                    tool.queued = tool.queued.saturating_sub(1);
                    if matches!(outcome, WriteOutcome::Partial) {
                        tool.state = ConnectionState::Broken;
                    }
                }
                prune_tool(&mut s, &name);
                shared.changed.notify_all();
            }
        }
    }
    // The last sender can disappear after a peer closes or a queued write
    // finishes. Close both halves on that path as well as on an explicit close.
    stdin.close_output();
}
fn reader<R: Read>(shared: Arc<Shared>, mut input: R, name: &str, probe: Option<Stream>) {
    let mut bytes = [0u8; 16384];
    while let Ok(n) = input.read(&mut bytes) {
        if n == 0 {
            break;
        }
        let data = bytes[..n].to_vec();
        if append(&shared, |stamp| Entry::Bytes {
            stamp,
            connection: name.into(),
            dir: Direction::In,
            op_id: None,
            bytes: data,
        })
        .is_err()
        {
            break;
        }
    }
    if let Some(probe) = probe {
        // EOF only ends the peer's write half. A zero-byte send detects a
        // fully closed peer without consuming or injecting protocol bytes.
        loop {
            if shared.state.lock().unwrap().ended {
                break;
            }
            if !os::peer_open(&probe) {
                break;
            }
            if !shared.state.lock().unwrap().tools.contains_key(name) {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
    let mut state = shared.state.lock().unwrap();
    if !state.ended {
        let mut entry = Entry::ConnectionClosed {
            stamp: stamp(&state.record),
            connection: name.into(),
        };
        let _ = state
            .record
            .append(&mut entry)
            .and_then(|()| state.record.sync().map(|_| ()));
        shared.changed.notify_all();
    }
    if let Some(tool) = state.tools.get_mut(name) {
        tool.state = ConnectionState::Closed;
        let _ = tool.sender.send(Input::Close);
    }
    prune_tool(&mut state, name);
}

pub fn run(mut bootstrap: Stream) -> io::Result<()> {
    os::keep_bootstrap_private(&bootstrap)?;
    let input = wire::decode::<_, SpawnInput>(&mut bootstrap)?
        .ok_or_else(|| io::Error::other("missing bootstrap"))?;
    if let Err(error) = os::detach_session() {
        let mut failed = SpawnResult::SetupFailed {
            stage: "session".into(),
            message: error.to_string(),
            os_error: error.raw_os_error(),
        };
        wire::encode(&mut bootstrap, &mut failed)?;
        return Ok(());
    }
    let result = setup(&input);
    let (mut acceptor, _socket_files, shared, mut child, rx) = match result {
        Ok(v) => v,
        Err((stage, error)) => {
            let result = if stage == "exec" {
                SpawnResult::ExecFailed {
                    message: error.to_string(),
                    os_error: error.raw_os_error(),
                }
            } else {
                SpawnResult::SetupFailed {
                    stage: stage.into(),
                    message: error.to_string(),
                    os_error: error.raw_os_error(),
                }
            };
            wire::encode(&mut bootstrap, &mut result.clone())?;
            return Ok(());
        }
    };
    let descriptor = {
        let s = shared.state.lock().unwrap();
        Descriptor {
            format_version: DESCRIPTOR_FORMAT_VERSION,
            protocol_version: PROTOCOL_VERSION,
            keeper_version: env!("CARGO_PKG_VERSION").into(),
            incarnation: s.incarnation.clone(),
            socket_path: socket_path(&input),
            keeper: s.keeper.clone(),
            child: Some(s.child.clone()),
        }
    };
    let published = (|| {
        append(&shared, |stamp| Entry::ConnectionOpened {
            stamp,
            connection: "stdio#0".into(),
        })?;
        append(&shared, |stamp| Entry::ConnectionOpened {
            stamp,
            connection: "stderr#0".into(),
        })?;
        let mut ready = SpawnResult::Ready { descriptor };
        wire::encode(&mut bootstrap, &mut ready)
    })();
    if let Err(error) = published {
        let stopped = shared.group.terminate(Duration::ZERO);
        if stopped.is_ok() {
            let _ = child.wait();
        }
        os::remove_listen_address(&socket_path(&input));
        let _ = fs::remove_file(Path::new(&input.session_directory).join(DESCRIPTOR_FILE));
        return Err(match stopped {
            Ok(()) => error,
            Err(cleanup) => io::Error::other(format!(
                "{error}; stopping the agent also failed: {cleanup}"
            )),
        });
    }
    drop(bootstrap);
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    {
        let sh = shared.clone();
        thread::spawn(move || writer(sh, stdin, rx, "stdio#0".into()));
    }
    let (drained_tx, drained_rx) = mpsc::channel();
    {
        let sh = shared.clone();
        let tx = drained_tx.clone();
        thread::spawn(move || {
            reader(sh, stdout, "stdio#0", None);
            let _ = tx.send(());
        });
    }
    {
        let sh = shared.clone();
        thread::spawn(move || {
            reader(sh, stderr, "stderr#0", None);
            let _ = drained_tx.send(());
        });
    }
    {
        let sh = shared.clone();
        thread::spawn(move || {
            let status = child.wait();
            let deadline = Instant::now() + Duration::from_millis(100);
            for _ in 0..2 {
                if drained_rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .is_err()
                {
                    break;
                }
            }
            let mut s = sh.state.lock().unwrap();
            if let Ok(status) = status {
                let mut entry = Entry::Exit {
                    stamp: stamp(&s.record),
                    code: status.code(),
                    signal: os::exit_signal(&status),
                };
                let _ = s.record.append(&mut entry);
            }
            s.ended = true;
            sh.changed.notify_all();
            sh.wake_loop();
        });
    }
    let mut next = 0u64;
    let mut tool_counts = BTreeMap::<String, u64>::new();
    acceptor.start()?;
    loop {
        let pass = acceptor.next(|| {
            let s = shared.state.lock().unwrap();
            s.ended && s.shutting_down && !s.stopping
        })?;
        for accepted in pass.accepted {
            match accepted {
                Accepted::Tool { channel, stream } => {
                    let count = tool_counts.entry(channel.clone()).or_insert(0);
                    *count += 1;
                    let name = format!("{}#{}", channel, count);
                    let output = stream.try_clone()?;
                    let probe = stream.try_clone()?;
                    let (tx, rx) = mpsc::channel();
                    {
                        let mut state = shared.state.lock().unwrap();
                        let mut entry = Entry::ConnectionOpened {
                            stamp: stamp(&state.record),
                            connection: name.clone(),
                        };
                        state.record.append(&mut entry)?;
                        state.record.sync()?;
                        state.tools.insert(
                            name.clone(),
                            ToolConnection {
                                sender: tx,
                                state: ConnectionState::Open,
                                queued: 0,
                            },
                        );
                        shared.changed.notify_all();
                    }
                    let sh = shared.clone();
                    let id = name.clone();
                    thread::spawn(move || writer(sh, output, rx, id));
                    let sh = shared.clone();
                    thread::spawn(move || reader(sh, stream, &name, Some(probe)));
                }
                Accepted::Control(stream) => {
                    next += 1;
                    let sh = shared.clone();
                    let id = next;
                    thread::spawn(move || {
                        let log = sh.clone();
                        if let Err(error) = control(stream, sh, id) {
                            let _ = writeln!(log.diagnostic.lock().unwrap(), "control: {error}");
                        }
                    });
                }
                Accepted::Trouble(message) => {
                    let _ = writeln!(shared.diagnostic.lock().unwrap(), "listener: {message}");
                }
            }
        }
        if pass.finished {
            break;
        }
    }
    os::remove_listen_address(&socket_path(&input));
    for channel in &input.launch.channels {
        if let ChannelSpec::UnixListen { path, .. } = channel {
            os::remove_listen_address(path);
        }
    }
    Ok(())
}
fn socket_path(input: &SpawnInput) -> String {
    os::control_address(&input.socket_root, std::process::id())
}
type Setup = (
    Acceptor,
    SocketFiles,
    Arc<Shared>,
    std::process::Child,
    mpsc::Receiver<Input>,
);
struct SocketFiles(Vec<String>);
impl Drop for SocketFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            os::remove_listen_address(path);
        }
    }
}
fn setup(input: &SpawnInput) -> Result<Setup, (&'static str, io::Error)> {
    validate_spawn(input).map_err(|e| ("validate", e))?;
    if input
        .launch
        .channels
        .iter()
        .filter(|c| matches!(c, ChannelSpec::Stdio { id } if id == "stdio"))
        .count()
        != 1
        || input
            .launch
            .channels
            .iter()
            .any(|c| matches!(c, ChannelSpec::Stdio { id } if id != "stdio"))
    {
        return Err((
            "channels",
            io::Error::new(io::ErrorKind::Unsupported, "one stdio channel is required"),
        ));
    }
    fs::create_dir_all(Path::new(&input.session_directory).join(RECORD_DIRECTORY))
        .map_err(|e| ("record", e))?;
    let record = Record::open(
        Path::new(&input.session_directory)
            .join(RECORD_DIRECTORY)
            .join(&input.incarnation),
    )
    .map_err(|e| ("record", e))?;
    let diagnostic = os::private_file(OpenOptions::new().create(true).append(true))
        .open(&input.diagnostic_log)
        .map_err(|e| ("diagnostic", e))?;
    let path = socket_path(input);
    let listener = Listener::bind(&path).map_err(|e| ("socket", e))?;
    let mut socket_files = SocketFiles(vec![path.clone()]);
    listener
        .restrict_to_user(&path)
        .map_err(|e| ("socket", e))?;
    let mut tool_listeners = Vec::new();
    for channel in &input.launch.channels {
        if let ChannelSpec::UnixListen {
            id,
            path: tool_path,
        } = channel
        {
            let tool = Listener::bind(tool_path).map_err(|e| ("tool-socket", e))?;
            socket_files.0.push(tool_path.clone());
            tool.restrict_to_user(tool_path)
                .map_err(|e| ("tool-socket", e))?;
            tool.nonblocking().map_err(|e| ("tool-socket", e))?;
            tool_listeners.push((id.clone(), tool));
        }
    }
    let (acceptor, wake) = Acceptor::new(listener, tool_listeners).map_err(|e| ("wake", e))?;
    let mut cmd = Command::new(&input.launch.command);
    cmd.args(&input.launch.args)
        .current_dir(&input.launch.cwd)
        .env_clear()
        .envs(&input.launch.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (mut child, group) = match os::spawn_child(&mut cmd) {
        Ok(spawned) => spawned,
        Err(error) => {
            os::remove_listen_address(&path);
            return Err(("exec", error));
        }
    };
    let pid = child.id();
    let result = (|| {
        let child_identity = ChildIdentity {
            pid,
            pgid: group.pgid(),
            started_at: os::child_start(&child)?,
        };
        let keeper = ProcessIdentity {
            pid: std::process::id(),
            started_at: os::process_start(std::process::id())?,
        };
        let descriptor = Descriptor {
            format_version: DESCRIPTOR_FORMAT_VERSION,
            protocol_version: PROTOCOL_VERSION,
            keeper_version: env!("CARGO_PKG_VERSION").into(),
            incarnation: input.incarnation.clone(),
            socket_path: path.clone(),
            keeper: keeper.clone(),
            child: Some(child_identity.clone()),
        };
        let f = File::create(Path::new(&input.session_directory).join(DESCRIPTOR_FILE))?;
        os::set_private(&f)?;
        serde_json::to_writer(f, &descriptor)?;
        Ok::<_, io::Error>((child_identity, keeper))
    })();
    let (child_identity, keeper) = match result {
        Ok(x) => x,
        Err(e) => {
            let abandoned = os::abandon(&mut child, &group);
            os::remove_listen_address(&path);
            return Err(match abandoned {
                Ok(()) => ("descriptor", e),
                Err(cleanup) => (
                    "cleanup",
                    io::Error::other(format!("{e}; stopping the agent also failed: {cleanup}")),
                ),
            });
        }
    };
    let (tx, rx) = mpsc::channel();
    let leases = Leases::new(record.max_epoch_seen());
    let state = State {
        record,
        leases,
        owner: None,
        ended: false,
        stopping: false,
        shutting_down: false,
        child: child_identity,
        keeper,
        incarnation: input.incarnation.clone(),
        cap: input.record_cap_bytes,
        input_open: true,
        queued: 0,
        tools: BTreeMap::new(),
    };
    let shared = Arc::new(Shared {
        state: Mutex::new(state),
        changed: Condvar::new(),
        stdin: tx,
        diagnostic: Mutex::new(diagnostic),
        wake,
        group,
    });
    Ok((acceptor, socket_files, shared, child, rx))
}
