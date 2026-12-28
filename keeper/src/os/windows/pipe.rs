//! Named pipes: byte-mode streams on overlapped handles, a listener that always has a free instance waiting, and the loop wake.
use std::{
    collections::VecDeque,
    io::{self, Read, Write},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex, Weak,
    },
    thread,
    time::Duration,
};
use windows_sys::Win32::Foundation::SetHandleInformation;
use windows_sys::Win32::{
    Foundation::{
        LocalFree, ERROR_BROKEN_PIPE, ERROR_INSUFFICIENT_BUFFER, ERROR_IO_PENDING, ERROR_NO_DATA,
        ERROR_OPERATION_ABORTED, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED,
        GENERIC_READ, GENERIC_WRITE, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE,
    },
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1,
        },
        GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    },
    Storage::FileSystem::{
        CreateFileW, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
        OPEN_EXISTING, PIPE_ACCESS_DUPLEX,
    },
    System::{
        Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, WaitNamedPipeW,
            NMPWAIT_WAIT_FOREVER, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
            PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
        },
        Threading::{CreateEventW, GetCurrentProcess, OpenProcessToken},
        IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
    },
};

const BUFFER_BYTES: u32 = 64 * 1024;

/// Encode text as a NUL-terminated UTF-16 string.
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// Wait for one overlapped call on the handle to finish and say how many bytes moved.
fn finish(handle: HANDLE, pending: &mut OVERLAPPED, refused: Option<io::Error>) -> io::Result<u32> {
    let mut moved = 0;
    if let Some(error) = refused {
        if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
            return Err(error);
        }
    }
    if unsafe { GetOverlappedResult(handle, pending, &mut moved, 1) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(moved)
}

/// Make an overlapped record whose completion is signalled on its own event.
fn pending_with_event() -> io::Result<(OVERLAPPED, OwnedHandle)> {
    let event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
    if event.is_null() {
        return Err(io::Error::last_os_error());
    }
    let mut pending: OVERLAPPED = unsafe { std::mem::zeroed() };
    pending.hEvent = event;
    Ok((pending, unsafe { OwnedHandle::from_raw_handle(event) }))
}

struct Inner {
    handle: OwnedHandle,
    closed: AtomicBool,
}

/// A connected, bidirectional byte stream: a named pipe end.
///
/// The handle is overlapped, so one thread can block reading while another
/// writes; a synchronous pipe handle would serialize the two. Clones share the
/// one handle, which closes when the last clone is dropped.
#[derive(Clone)]
pub struct Stream(Arc<Inner>);

impl Stream {
    fn new(handle: OwnedHandle) -> Stream {
        Stream(Arc::new(Inner {
            handle,
            closed: AtomicBool::new(false),
        }))
    }

    fn raw(&self) -> HANDLE {
        self.0.handle.as_raw_handle() as HANDLE
    }

    /// Another end of the same connection, for another thread.
    pub fn try_clone(&self) -> io::Result<Stream> {
        Ok(self.clone())
    }

    /// Move bytes one way: read into the buffer, or write from it.
    fn transfer(&self, buffer: *mut u8, length: u32, reading: bool) -> io::Result<usize> {
        let (mut pending, _event) = pending_with_event()?;
        let started = unsafe {
            if reading {
                ReadFile(
                    self.raw(),
                    buffer.cast(),
                    length,
                    ptr::null_mut(),
                    &mut pending,
                )
            } else {
                WriteFile(
                    self.raw(),
                    buffer.cast(),
                    length,
                    ptr::null_mut(),
                    &mut pending,
                )
            }
        } != 0;
        let refused = (!started).then(io::Error::last_os_error);
        if !started && self.0.closed.load(Ordering::SeqCst) {
            // A close can land between the caller's check and the call above.
            unsafe { CancelIoEx(self.raw(), &pending) };
        }
        match finish(self.raw(), &mut pending, refused) {
            Ok(moved) => Ok(moved as usize),
            Err(error) => {
                match error.raw_os_error().map(|code| code as u32) {
                    Some(
                        ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_OPERATION_ABORTED,
                    ) if reading => Ok(0),
                    Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_OPERATION_ABORTED) => {
                        Err(io::ErrorKind::BrokenPipe.into())
                    }
                    _ => Err(error),
                }
            }
        }
    }

    /// Close both directions, waking any thread blocked on this stream.
    pub fn close(&self) {
        self.0.closed.store(true, Ordering::SeqCst);
        unsafe { CancelIoEx(self.raw(), ptr::null()) };
    }
}

impl Read for Stream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.0.closed.load(Ordering::SeqCst) {
            return Ok(0);
        }
        let length = buffer.len().min(u32::MAX as usize) as u32;
        self.transfer(buffer.as_mut_ptr(), length, true)
    }
}

impl Write for Stream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.closed.load(Ordering::SeqCst) {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let length = bytes.len().min(u32::MAX as usize) as u32;
        self.transfer(bytes.as_ptr().cast_mut(), length, false)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Close both directions of a stream, waking any thread blocked reading it.
pub fn close(stream: &Stream) {
    stream.close();
}

/// Say whether the peer still has its end open. A pipe has no half-close, so
/// a reader that saw EOF already knows the peer is gone.
pub fn peer_open(_probe: &Stream) -> bool {
    false
}

/// Connect to the bootstrap pipe the host is serving under this name.
pub fn bootstrap_stream(name: &str) -> io::Result<Stream> {
    let address = wide(&format!(r"\\.\pipe\{name}"));
    loop {
        let handle = unsafe {
            CreateFileW(
                address.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED,
                ptr::null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE {
            return Ok(Stream::new(unsafe { OwnedHandle::from_raw_handle(handle) }));
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_PIPE_BUSY as i32) {
            return Err(error);
        }
        // Every instance is busy: wait for the host to serve another.
        unsafe { WaitNamedPipeW(address.as_ptr(), NMPWAIT_WAIT_FOREVER) };
    }
}

/// Keep the bootstrap channel out of the child process.
pub fn keep_bootstrap_private(bootstrap: &Stream) -> io::Result<()> {
    if unsafe { SetHandleInformation(bootstrap.raw(), HANDLE_FLAG_INHERIT, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// A security descriptor that grants the current user alone full access.
///
/// This is parity with the 0600 Unix sockets, not extra protection: without
/// it an elevated and a non-elevated process cannot open each other's pipes.
struct UserOnly(*mut core::ffi::c_void);

// The descriptor is read-only after creation.
unsafe impl Send for UserOnly {}
unsafe impl Sync for UserOnly {}

impl UserOnly {
    /// Build the descriptor from the SID of the user running this process.
    fn new() -> io::Result<UserOnly> {
        let mut token = ptr::null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = unsafe { OwnedHandle::from_raw_handle(token) };
        let mut needed = 0;
        unsafe {
            GetTokenInformation(
                token.as_raw_handle() as HANDLE,
                TokenUser,
                ptr::null_mut(),
                0,
                &mut needed,
            )
        };
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) {
            return Err(error);
        }
        // u64 elements keep the buffer aligned for TOKEN_USER.
        let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];
        if unsafe {
            GetTokenInformation(
                token.as_raw_handle() as HANDLE,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
        let mut text = ptr::null_mut();
        if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let sid = {
            let length = (0..).take_while(|&i| unsafe { *text.add(i) } != 0).count();
            String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) })
        };
        unsafe { LocalFree(text.cast()) };
        let sddl = wide(&format!("D:P(A;;GA;;;{sid})"));
        let mut descriptor = ptr::null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(UserOnly(descriptor))
    }
}

impl Drop for UserOnly {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

/// What a listener's thread and a retire share, under one lock.
struct Slot {
    /// The instance the serve thread is blocked on, as a raw handle.
    waiting: Option<usize>,
    /// The serve thread has been started and has not yet dropped its instances.
    serving: bool,
}

/// What it takes to retire a listener at shutdown: its pipe name stays
/// connectable while any instance of it exists, so its idle instances must go
/// before retiring returns, as a Unix socket file does when it is unlinked.
///
/// Instances are created only under the `slot` lock and only while not
/// stopped, and `retire` sets the flag under that same lock, so a retire either
/// finds an instance to cancel or the listener sees the flag before it creates
/// one. The connections handed out are closed (flag and CancelIoEx, never
/// DisconnectNamedPipe, which would throw away a reply not yet read); their
/// server handles are released when their own threads drop them or the process
/// exits, so unlike an unlinked file the name can outlive this call for those.
struct Retire {
    stopped: AtomicBool,
    slot: Mutex<Slot>,
    /// Signalled when the serve thread has dropped its instances.
    ended: Condvar,
    /// The connections handed out; closing them wakes their threads.
    streams: Mutex<Vec<Weak<Inner>>>,
}

impl Retire {
    /// Remember a handed-out connection, forgetting those already gone.
    fn watch(&self, stream: &Stream) {
        let mut streams = self.streams.lock().unwrap();
        streams.retain(|stream| stream.strong_count() > 0);
        streams.push(Arc::downgrade(&stream.0));
    }
}

/// Tells a retire waiting on it that the serve thread has dropped its instances.
struct Over(Arc<Retire>);

impl Drop for Over {
    fn drop(&mut self) {
        self.0.slot.lock().unwrap().serving = false;
        self.0.ended.notify_all();
    }
}

/// Every bound listener's retire handle, by pipe name.
static LISTENERS: Mutex<Vec<(String, Arc<Retire>)>> = Mutex::new(Vec::new());

/// Make a pipe name stop answering: no idle instance is left when this
/// returns and none is created after, and the connections it handed out are
/// closed, so a late client finds no pipe (not found) rather than one that is
/// accepted and then dropped.
pub(super) fn retire(address: &str) {
    let found = {
        let mut all = LISTENERS.lock().unwrap();
        all.iter()
            .position(|(name, _)| name == address)
            .map(|at| all.remove(at).1)
    };
    let Some(retire) = found else {
        return;
    };
    {
        let slot = retire.slot.lock().unwrap();
        retire.stopped.store(true, Ordering::SeqCst);
        // The serve thread clears this under the same lock before it hands an
        // instance over, so the handle is still its own while it is cancelled.
        if let Some(handle) = slot.waiting {
            unsafe { CancelIoEx(handle as HANDLE, ptr::null()) };
        }
    }
    let streams = std::mem::take(&mut *retire.streams.lock().unwrap());
    for stream in streams.into_iter().filter_map(|stream| stream.upgrade()) {
        Stream(stream).close();
    }
    // The real event: the serve thread, woken by the cancel above or finding
    // the flag, has dropped its idle instances.
    let mut slot = retire.slot.lock().unwrap();
    while slot.serving {
        slot = retire.ended.wait(slot).unwrap();
    }
}

/// A named pipe that keeps one instance waiting for the next client.
pub struct Listener {
    name: Vec<u16>,
    access: Arc<UserOnly>,
    waiting: Option<OwnedHandle>,
    retire: Arc<Retire>,
}

impl Listener {
    /// Create the first instance, so the name exists before the host connects.
    pub fn bind(address: &str) -> io::Result<Listener> {
        let name = wide(address);
        let access = Arc::new(UserOnly::new()?);
        let waiting = Some(instance(&name, &access, true)?);
        let retire = Arc::new(Retire {
            stopped: AtomicBool::new(false),
            slot: Mutex::new(Slot {
                waiting: None,
                serving: false,
            }),
            ended: Condvar::new(),
            streams: Mutex::new(Vec::new()),
        });
        LISTENERS
            .lock()
            .unwrap()
            .push((address.to_owned(), retire.clone()));
        Ok(Listener {
            name,
            access,
            waiting,
            retire,
        })
    }

    /// Make the pipe usable by the user alone: its security descriptor already says so.
    pub fn restrict_to_user(&self, _address: &str) -> io::Result<()> {
        Ok(())
    }

    /// Accepting is a thread's blocking wait, so there is nothing to switch.
    pub fn nonblocking(&self) -> io::Result<()> {
        Ok(())
    }
}

/// Create one pipe instance: byte mode, overlapped, local clients only.
fn instance(name: &[u16], access: &UserOnly, first: bool) -> io::Result<OwnedHandle> {
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: access.0,
        bInheritHandle: 0,
    };
    let first = if first {
        FILE_FLAG_FIRST_PIPE_INSTANCE
    } else {
        0
    };
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | first,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            BUFFER_BYTES,
            BUFFER_BYTES,
            0,
            &attributes,
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

/// Wait until a client connects to the instance, or the listener is retired.
fn connect(instance: &OwnedHandle, stopped: &AtomicBool) -> io::Result<()> {
    let (mut pending, _event) = pending_with_event()?;
    let handle = instance.as_raw_handle() as HANDLE;
    if unsafe { ConnectNamedPipe(handle, &mut pending) } == 0 {
        let error = io::Error::last_os_error();
        match error.raw_os_error().map(|code| code as u32) {
            // The client got in between the create and this call.
            Some(ERROR_PIPE_CONNECTED) => return Ok(()),
            Some(ERROR_IO_PENDING) => {
                // A retire that ran before the connect was issued found nothing
                // pending to cancel; so once it is pending, look at the flag
                // again: either that cancel lands on this connect, or the flag
                // is seen here and this connect is cancelled.
                if stopped.load(Ordering::SeqCst) {
                    unsafe { CancelIoEx(handle, &pending) };
                }
            }
            _ => return Err(error),
        }
    }
    finish(handle, &mut pending, None).map(|_| ())
}

/// A connection the server loop now has to serve.
pub enum Accepted {
    Control(Stream),
    Tool {
        channel: String,
        stream: Stream,
    },
    /// A listener failed; the loop goes on and the server logs it.
    Trouble(String),
}

/// What one pass of the accept loop found.
pub struct Pass {
    /// Every connection that arrived since the last pass.
    pub accepted: Vec<Accepted>,
    /// The server is shutting down: serve `accepted`, then stop.
    pub finished: bool,
}

/// What a listener thread tells the loop.
enum Event {
    Accepted(Accepted),
    Woken,
}

/// Waits for the next connections on the listeners, or for a wake.
///
/// One thread per listener blocks in ConnectNamedPipe and feeds one channel;
/// the loop's wake is a message on the same channel. Each connection waits in
/// its listener's queue until a pass takes it, one per listener per pass.
pub struct Acceptor {
    events: mpsc::Receiver<Event>,
    sender: mpsc::Sender<Event>,
    listeners: Vec<(Option<String>, Listener)>,
    tools: Vec<(String, VecDeque<Stream>)>,
    control: VecDeque<Stream>,
    trouble: Vec<String>,
}

/// Wakes the server loop from any thread.
pub struct Waker(mpsc::Sender<Event>);

impl Waker {
    /// Make the loop's current or next wait return.
    pub fn wake(&self) {
        let _ = self.0.send(Event::Woken);
    }
}

/// Serve one listener: connect a client, hand it over, and always get an idle instance back up.
fn serve(listener: Listener, channel: Option<String>, events: mpsc::Sender<Event>) {
    let over = Over(listener.retire.clone());
    // The listener, and every instance it holds, is dropped inside this call,
    // before `over` tells a retire that the name's instances are gone.
    serve_instances(listener, channel, events);
    drop(over);
}

fn serve_instances(mut listener: Listener, channel: Option<String>, events: mpsc::Sender<Event>) {
    let mut last = String::new();
    let mut report = |what: &str, error: &io::Error| {
        let message = format!("{what}: {error}");
        if message != last {
            let _ = events.send(Event::Accepted(Accepted::Trouble(message.clone())));
            last = message;
        }
        thread::sleep(Duration::from_millis(100));
    };
    let retire = listener.retire.clone();
    let stopped = || retire.stopped.load(Ordering::SeqCst);
    loop {
        // Take the idle instance, creating one only while not retired, and
        // publish it, all under the lock a retire sets its flag under.
        let created = {
            let mut slot = retire.slot.lock().unwrap();
            if stopped() {
                return;
            }
            let waiting = match listener.waiting.take() {
                Some(waiting) => Ok(waiting),
                None => instance(&listener.name, &listener.access, false),
            };
            if let Ok(waiting) = &waiting {
                slot.waiting = Some(waiting.as_raw_handle() as usize);
            }
            waiting
        };
        let waiting = match created {
            Ok(waiting) => waiting,
            Err(error) => {
                report("create pipe instance", &error);
                continue;
            }
        };
        let connected = connect(&waiting, &retire.stopped);
        retire.slot.lock().unwrap().waiting = None;
        // Retired: dropping the instance (and any client just connected) is
        // all that is left to do.
        if stopped() {
            return;
        }
        match connected {
            Ok(()) => {
                // A failure to put the next instance up must not withhold the
                // client already connected: the loop above retries it.
                let next = {
                    let _slot = retire.slot.lock().unwrap();
                    if stopped() {
                        return;
                    }
                    instance(&listener.name, &listener.access, false)
                };
                match next {
                    Ok(next) => listener.waiting = Some(next),
                    Err(error) => report("create pipe instance", &error),
                }
                let stream = Stream::new(waiting);
                retire.watch(&stream);
                if stopped() {
                    stream.close();
                    return;
                }
                let accepted = match &channel {
                    None => Accepted::Control(stream),
                    Some(channel) => Accepted::Tool {
                        channel: channel.clone(),
                        stream,
                    },
                };
                if events.send(Event::Accepted(accepted)).is_err() {
                    return;
                }
            }
            // The client came and went before the connect: Windows wants the
            // instance disconnected before it is used again.
            Err(error) if error.raw_os_error() == Some(ERROR_NO_DATA as i32) => {
                if unsafe { DisconnectNamedPipe(waiting.as_raw_handle() as HANDLE) } != 0 {
                    listener.waiting = Some(waiting);
                } else {
                    report("disconnect pipe instance", &io::Error::last_os_error());
                }
            }
            // Anything else leaves the instance unusable: close it and start over.
            Err(error) => report("connect pipe instance", &error),
        }
    }
}

impl Acceptor {
    /// Hold the control listener and each named tool listener, plus a wake channel.
    pub fn new(control: Listener, tools: Vec<(String, Listener)>) -> io::Result<(Acceptor, Waker)> {
        let (sender, events) = mpsc::channel::<Event>();
        let queues = tools
            .iter()
            .map(|(id, _)| (id.clone(), VecDeque::new()))
            .collect();
        let listeners = std::iter::once((None, control))
            .chain(tools.into_iter().map(|(id, l)| (Some(id), l)))
            .collect();
        Ok((
            Acceptor {
                events,
                sender: sender.clone(),
                listeners,
                tools: queues,
                control: VecDeque::new(),
                trouble: Vec::new(),
            },
            Waker(sender),
        ))
    }

    /// Begin accepting: one thread per listener from here on.
    pub fn start(&mut self) -> io::Result<()> {
        for (channel, listener) in self.listeners.drain(..) {
            // Marked before the thread runs, so a retire in between waits for it.
            listener.retire.slot.lock().unwrap().serving = true;
            let events = self.sender.clone();
            thread::spawn(move || serve(listener, channel, events));
        }
        Ok(())
    }

    /// File what a listener thread sent under the queue it belongs to.
    fn file(&mut self, event: Event) {
        match event {
            Event::Woken => {}
            Event::Accepted(Accepted::Control(stream)) => self.control.push_back(stream),
            Event::Accepted(Accepted::Tool { channel, stream }) => {
                if let Some((_, queue)) = self.tools.iter_mut().find(|(id, _)| *id == channel) {
                    queue.push_back(stream);
                }
            }
            Event::Accepted(Accepted::Trouble(message)) => self.trouble.push(message),
        }
    }

    /// One pass of the accept loop, as on Unix: one connection from each tool listener, the end check, one control connection. It waits only when nothing is queued.
    pub fn next(&mut self, finished: impl Fn() -> bool) -> io::Result<Pass> {
        let idle = self.control.is_empty()
            && self.trouble.is_empty()
            && self.tools.iter().all(|(_, queue)| queue.is_empty());
        // Filing is bounded too: one event per tool listener, plus control,
        // plus one for trouble or a wake. The rest wait in the channel.
        let mut room = self.tools.len() + 2;
        if idle {
            let event = self
                .events
                .recv()
                .map_err(|_| io::Error::other("every listener stopped"))?;
            self.file(event);
            room -= 1;
        }
        while room > 0 {
            let Ok(event) = self.events.try_recv() else {
                break;
            };
            self.file(event);
            room -= 1;
        }
        let mut accepted: Vec<Accepted> = self.trouble.drain(..).map(Accepted::Trouble).collect();
        for (channel, queue) in &mut self.tools {
            if let Some(stream) = queue.pop_front() {
                accepted.push(Accepted::Tool {
                    channel: channel.clone(),
                    stream,
                });
            }
        }
        if finished() {
            return Ok(Pass {
                accepted,
                finished: true,
            });
        }
        if let Some(stream) = self.control.pop_front() {
            accepted.push(Accepted::Control(stream));
        }
        Ok(Pass {
            accepted,
            finished: false,
        })
    }
}
