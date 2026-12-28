//! The Unix backend: macOS and Linux. This is the code that used to sit in
//! main.rs, server.rs, spawn.rs, record.rs and record/checkpoint.rs, moved here.
use crate::protocol::{Clock, ProcessStart, MAX_SOCKET_PATH_BYTES};
use std::{
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, FileExt, OpenOptionsExt, PermissionsExt},
        io::{AsRawFd, FromRawFd},
        net::{UnixListener, UnixStream},
        process::{CommandExt, ExitStatusExt},
    },
    path::{Component, Path, PathBuf},
    process::{Child, Command, ExitStatus},
    thread,
    time::{Duration, Instant},
};

/// The argument that hands Keeper its private bootstrap channel.
pub const BOOTSTRAP_FLAG: &str = "--bootstrap-fd";

/// A connected, bidirectional byte stream: a Unix socket here.
pub type Stream = UnixStream;

/// The directory a private socket must live under, already resolved.
pub type SocketRoot = PathBuf;

/// The clock `now_ms` reads, as Identity reports it.
pub const CLOCK: Clock = Clock::Monotonic;

/// Open the bootstrap channel named by the flag's value: fd 3, with every other host descriptor closed and stdio on /dev/null.
pub fn bootstrap_stream(value: &str) -> io::Result<Stream> {
    let fd = value
        .parse::<i32>()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "bootstrap fd"))?;
    // Reserve fd 3 for bootstrap, then discard all host descriptors.
    if fd < 0 || (fd != 3 && unsafe { libc::dup2(fd, 3) } < 0) {
        return Err(io::Error::last_os_error());
    }
    let descriptors = fs::read_dir("/dev/fd")?
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
        .collect::<Vec<_>>();
    for other in descriptors {
        if other > 3 {
            unsafe {
                libc::close(other);
            }
        }
    }
    let null = unsafe { libc::open(c"/dev/null".as_ptr(), libc::O_RDWR) };
    if null < 0 {
        return Err(io::Error::last_os_error());
    }
    // Keep the source above stdio, even if the caller closed fd 0/1/2.
    let source = unsafe { libc::fcntl(null, libc::F_DUPFD_CLOEXEC, 4) };
    unsafe {
        libc::close(null);
    }
    if source < 0 {
        return Err(io::Error::last_os_error());
    }
    for target in 0..=2 {
        if unsafe { libc::dup2(source, target) } < 0 {
            unsafe {
                libc::close(source);
            }
            return Err(io::Error::last_os_error());
        }
    }
    unsafe {
        libc::close(source);
    }
    Ok(unsafe { UnixStream::from_raw_fd(3) })
}

/// Keep the bootstrap channel out of the child process.
pub fn keep_bootstrap_private(bootstrap: &Stream) -> io::Result<()> {
    // The bootstrap channel must not leak into the child process.
    if unsafe { libc::fcntl(bootstrap.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Become our own session leader unless the host already launched us detached.
pub fn detach_session() -> io::Result<()> {
    // A host may already have launched us detached; otherwise detach here.
    if unsafe { libc::getsid(0) } != std::process::id() as i32 && unsafe { libc::setsid() } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Close both directions of a stream, waking any thread blocked reading it.
pub fn close(stream: &Stream) {
    // ENOTCONN means the socket is already disconnected. Its reader
    // sees EOF, and the removed tool entry also releases the EOF probe.
    let _ = stream.shutdown(std::net::Shutdown::Both);
}

/// Say whether the peer still has its end open, without consuming or injecting protocol bytes.
pub fn peer_open(probe: &Stream) -> bool {
    // EOF only ends the peer's write half. A zero-byte send detects a
    // fully closed peer without consuming or injecting protocol bytes.
    #[cfg(target_os = "macos")]
    let flags = 0;
    #[cfg(not(target_os = "macos"))]
    let flags = libc::MSG_NOSIGNAL;
    unsafe { libc::send(probe.as_raw_fd(), std::ptr::null(), 0, flags) >= 0 }
}

/// A listening Unix socket.
pub struct Listener(UnixListener);

impl Listener {
    /// Bind a socket at the path.
    pub fn bind(path: &str) -> io::Result<Listener> {
        Ok(Listener(UnixListener::bind(path)?))
    }

    /// Make the socket readable only by the user.
    pub fn restrict_to_user(&self, path: &str) -> io::Result<()> {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
    }

    /// Let the accept loop poll this listener without blocking on it.
    pub fn nonblocking(&self) -> io::Result<()> {
        self.0.set_nonblocking(true)
    }
}

/// Take a listen address out of the file system, if it was ever put there.
pub fn remove_listen_address(path: &str) {
    let _ = fs::remove_file(path);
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
    /// At most one connection per tool listener, then at most one control connection.
    pub accepted: Vec<Accepted>,
    /// The server is shutting down: serve `accepted`, then stop.
    pub finished: bool,
}

/// Waits for the next connections on the listeners, or for a wake.
pub struct Acceptor {
    control: UnixListener,
    tools: Vec<(String, UnixListener)>,
    wake_read: UnixStream,
}

/// Wakes the server loop from any thread.
pub struct Waker(UnixStream);

impl Waker {
    /// Make the loop's current or next wait return.
    pub fn wake(&self) {
        let _ = (&self.0).write(&[1]);
    }
}

impl Acceptor {
    /// Watch the control listener and each named tool listener, plus a wake channel.
    pub fn new(control: Listener, tools: Vec<(String, Listener)>) -> io::Result<(Acceptor, Waker)> {
        let (wake_read, wake_write) = UnixStream::pair()?;
        wake_read.set_nonblocking(true)?;
        wake_write.set_nonblocking(true)?;
        Ok((
            Acceptor {
                control: control.0,
                tools: tools.into_iter().map(|(id, l)| (id, l.0)).collect(),
                wake_read,
            },
            Waker(wake_write),
        ))
    }

    /// Begin accepting: the control listener is polled without blocking from here on.
    pub fn start(&mut self) -> io::Result<()> {
        self.control.set_nonblocking(true)
    }

    /// One pass of the accept loop: one connection from each tool listener, the end check, one control connection, else wait.
    pub fn next(&mut self, finished: impl Fn() -> bool) -> io::Result<Pass> {
        let mut accepted = Vec::new();
        let mut accepted_tool = false;
        for (channel, listener) in &mut self.tools {
            match listener.accept() {
                Ok((stream, _)) => {
                    accepted_tool = true;
                    stream.set_nonblocking(false)?;
                    #[cfg(target_os = "macos")]
                    {
                        let value: libc::c_int = 1;
                        if unsafe {
                            libc::setsockopt(
                                stream.as_raw_fd(),
                                libc::SOL_SOCKET,
                                libc::SO_NOSIGPIPE,
                                (&value as *const libc::c_int).cast(),
                                std::mem::size_of_val(&value) as libc::socklen_t,
                            )
                        } < 0
                        {
                            continue;
                        }
                    }
                    accepted.push(Accepted::Tool {
                        channel: channel.clone(),
                        stream,
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                Err(_) => thread::sleep(Duration::from_millis(10)),
            }
        }
        if finished() {
            return Ok(Pass {
                accepted,
                finished: true,
            });
        }
        match self.control.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false)?;
                accepted.push(Accepted::Control(stream));
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                if !accepted_tool {
                    let mut fds = Vec::with_capacity(self.tools.len() + 2);
                    fds.push(libc::pollfd {
                        fd: self.wake_read.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    });
                    fds.push(libc::pollfd {
                        fd: self.control.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    });
                    fds.extend(self.tools.iter().map(|(_, listener)| libc::pollfd {
                        fd: listener.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    }));
                    if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) } < 0 {
                        thread::sleep(Duration::from_millis(10));
                    }
                    if fds[0].revents & libc::POLLIN != 0 {
                        let mut bytes = [0; 256];
                        while self.wake_read.read(&mut bytes).is_ok_and(|n| n > 0) {}
                    }
                }
            }
            Err(_) => thread::sleep(Duration::from_millis(10)),
        }
        Ok(Pass {
            accepted,
            finished: false,
        })
    }
}

/// The address of this Keeper's control socket under the socket root.
pub fn control_address(socket_root: &str, pid: u32) -> String {
    Path::new(socket_root)
        .join(format!("k-{}.sock", pid))
        .to_string_lossy()
        .into_owned()
}

/// Check the socket root is an absolute, existing directory and resolve it.
pub fn validate_socket_root(socket_root: &str) -> io::Result<SocketRoot> {
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidInput, message);
    let root_path = Path::new(socket_root);
    if !root_path.is_absolute() {
        return Err(invalid("socket root must be absolute"));
    }
    let root = fs::canonicalize(root_path)?;
    if !root.is_dir() {
        return Err(invalid("socket root must be a directory"));
    }
    Ok(root)
}

/// Check a tool socket path is short, absolute, plain and inside the socket root; parents must already exist, and resolving them prevents symlink escape.
pub fn validate_listen_address(path: &str, root: &SocketRoot) -> io::Result<()> {
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidInput, message);
    let path = Path::new(path);
    if !path.is_absolute()
        || path.as_os_str().as_bytes().len() > MAX_SOCKET_PATH_BYTES
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err(invalid("invalid socket path"));
    }
    let parent = path
        .parent()
        .ok_or_else(|| invalid("socket parent missing"))?;
    if !fs::canonicalize(parent)?.starts_with(root) || path.file_name().is_none() {
        return Err(invalid("socket path outside socket root"));
    }
    Ok(())
}

/// Read the monotonic clock in milliseconds.
pub fn now_ms() -> u64 {
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut t) };
    (t.tv_sec as u64) * 1000 + (t.tv_nsec as u64) / 1_000_000
}

/// Read a process's exact OS birth identity.
#[cfg(target_os = "macos")]
pub fn process_start(pid: u32) -> io::Result<ProcessStart> {
    #[repr(C)]
    struct Bsd {
        fields: [u32; 12],
        comm: [u8; 16],
        name: [u8; 32],
        more: [u32; 6],
        sec: u64,
        micros: u64,
    }
    #[link(name = "proc")]
    extern "C" {
        fn proc_pidinfo(
            pid: i32,
            flavor: i32,
            arg: u64,
            buffer: *mut libc::c_void,
            size: i32,
        ) -> i32;
    }
    let mut info: Bsd = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<Bsd>() as i32;
    if unsafe { proc_pidinfo(pid as i32, 3, 0, (&mut info as *mut Bsd).cast(), size) } != size {
        return Err(io::Error::last_os_error());
    }
    Ok(ProcessStart::Macos {
        unix_seconds: info.sec.to_string(),
        micros: info.micros as u32,
    })
}
/// Read a process's exact OS birth identity.
#[cfg(target_os = "linux")]
pub fn process_start(pid: u32) -> io::Result<ProcessStart> {
    // The boot id and the kernel's raw start ticks, as Hyper reads them.
    let invalid = |what: &str| io::Error::new(io::ErrorKind::InvalidData, what.to_owned());
    let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")?
        .trim()
        .to_owned();
    // Bytes: the name may be any bytes. Fields after the name, which ends at
    // the last ')': state is field 3, starttime field 22.
    let stat = fs::read(format!("/proc/{pid}/stat"))?;
    let name_end = stat
        .iter()
        .rposition(|&b| b == b')')
        .ok_or_else(|| invalid("proc stat"))?;
    let after_name =
        std::str::from_utf8(&stat[name_end + 1..]).map_err(|_| invalid("proc stat"))?;
    let ticks = after_name
        .split_whitespace()
        .nth(19)
        .filter(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| invalid("proc stat starttime"))?
        .to_owned();
    if boot_id.is_empty() {
        return Err(invalid("boot id"));
    }
    Ok(ProcessStart::Linux { boot_id, ticks })
}
/// Read a process's exact OS birth identity.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn process_start(_pid: u32) -> io::Result<ProcessStart> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "macOS and Linux only",
    ))
}

/// Everything the agent started, so it can be stopped together: its process group.
pub struct Group {
    pgid: u32,
}

/// Start the command as the leader of a new process group.
pub fn spawn_child(cmd: &mut Command) -> io::Result<(Child, Group)> {
    let child = cmd.process_group(0).spawn()?;
    let group = Group { pgid: child.id() };
    Ok((child, group))
}

impl Group {
    /// The process group id, which Unix descriptors report.
    pub fn pgid(&self) -> Option<u32> {
        Some(self.pgid)
    }

    /// Ask the whole group to end, then force it after the grace period. Kill failures are ignored, as ever on Unix.
    pub fn terminate(&self, grace: Duration) -> io::Result<()> {
        let pgid = self.pgid;
        unsafe { libc::kill(-(pgid as i32), libc::SIGTERM) };
        let deadline = Instant::now() + grace;
        loop {
            if unsafe { libc::kill(-(pgid as i32), 0) } < 0
                && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            {
                return Ok(());
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(
                Duration::from_millis(10).min(deadline.saturating_duration_since(Instant::now())),
            );
        }
        unsafe { libc::kill(-(pgid as i32), libc::SIGKILL) };
        Ok(())
    }
}

/// Stop an agent whose launch failed after it started.
pub fn abandon(child: &mut Child, _group: &Group) -> io::Result<()> {
    let _ = child.kill();
    let _ = child.wait();
    Ok(())
}

/// Read the exact OS birth identity of a process we spawned.
pub fn child_start(child: &Child) -> io::Result<ProcessStart> {
    process_start(child.id())
}

/// The signal that ended a process, as text, if one did.
pub fn exit_signal(status: &ExitStatus) -> Option<String> {
    status.signal().map(|x| x.to_string())
}

/// How strongly to lock a file.
pub enum Lock {
    Shared,
    Exclusive,
}

/// Take the lock without waiting; it is released when the file is closed.
pub fn lock_file(file: &File, lock: Lock) -> io::Result<()> {
    let mode = match lock {
        Lock::Shared => libc::LOCK_SH,
        Lock::Exclusive => libc::LOCK_EX,
    };
    if unsafe { libc::flock(file.as_raw_fd(), mode | libc::LOCK_NB) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Open a file so every write lands at its end.
pub fn open_append(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    options.append(true).open(path)
}

/// Cut a file to the given length; later appends still land at its end.
pub fn truncate(file: &File, length: u64) -> io::Result<()> {
    file.set_len(length)
}

/// Make a file's data durable.
pub fn sync_file(file: &File) -> io::Result<()> {
    if unsafe { libc::fsync(file.as_raw_fd()) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Make a directory's entries durable.
pub fn sync_dir(directory: &Path) -> io::Result<()> {
    sync_file(&File::open(directory)?)
}

/// Create files readable only by the user.
pub fn private_file(options: &mut OpenOptions) -> &mut OpenOptions {
    options.mode(0o600)
}

/// Create directories readable only by the user.
pub fn private_dir(builder: &mut DirBuilder) -> &mut DirBuilder {
    builder.mode(0o700)
}

/// Make an existing file readable only by the user.
pub fn set_private(file: &File) -> io::Result<()> {
    file.set_permissions(fs::Permissions::from_mode(0o600))
}

/// Fill the buffer from an exact file offset.
pub fn read_exact_at(file: &File, buffer: &mut [u8], offset: u64) -> io::Result<()> {
    file.read_exact_at(buffer, offset)
}

/// Write all the bytes at an exact file offset.
pub fn write_all_at(file: &File, bytes: &[u8], offset: u64) -> io::Result<()> {
    file.write_all_at(bytes, offset)
}

/// Say whether the error is the disk being full.
pub fn is_disk_full(error: &io::Error) -> bool {
    error.raw_os_error() == Some(libc::ENOSPC)
}
