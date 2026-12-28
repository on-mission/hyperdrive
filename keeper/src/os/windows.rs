//! The Windows backend: named pipes, a Job Object, FILETIME identities and
//! LockFileEx, answering the same `os::` surface as the Unix backend.
mod pipe;
pub use pipe::*;

use crate::protocol::{Clock, ProcessStart, MAX_SOCKET_PATH_BYTES};
use std::{
    fs::{DirBuilder, File, OpenOptions},
    io::{self, Seek, SeekFrom},
    os::windows::{
        fs::{FileExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::{ChildExt, CommandExt},
    },
    path::Path,
    process::{Child, Command, ExitStatus},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{ERROR_DISK_FULL, ERROR_HANDLE_DISK_FULL, ERROR_LOCK_VIOLATION, FILETIME, HANDLE},
    Storage::FileSystem::{
        LockFileEx, FILE_GENERIC_WRITE, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    },
    System::{
        JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject},
        SystemInformation::GetTickCount64,
        Threading::{
            GetProcessTimes, OpenProcess, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
        IO::OVERLAPPED,
    },
};

/// The prefix every Windows pipe name starts with.
const PIPE_PREFIX: &str = r"\\.\pipe\";

/// The argument that hands Keeper its private bootstrap channel.
pub const BOOTSTRAP_FLAG: &str = "--bootstrap-pipe";

/// The pipe-name prefix a private pipe must live under.
pub type SocketRoot = String;

/// The clock `now_ms` reads, as Identity reports it.
pub const CLOCK: Clock = Clock::Windows;

/// Say what a pipe name looks like past the prefix: one non-empty segment with no backslash.
fn pipe_segment(name: &str) -> Option<&str> {
    name.strip_prefix(PIPE_PREFIX)
        .filter(|rest| !rest.is_empty() && !rest.contains('\\'))
}

/// The address of this Keeper's control pipe: the socket root, then `k-<pid>`.
pub fn control_address(socket_root: &str, pid: u32) -> String {
    format!("{socket_root}k-{pid}")
}

/// Check the socket root is a pipe-name prefix.
pub fn validate_socket_root(socket_root: &str) -> io::Result<SocketRoot> {
    if pipe_segment(socket_root).is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket root must be a pipe name prefix",
        ));
    }
    Ok(socket_root.to_owned())
}

/// Check a tool pipe name is short, plain and starts with the socket root.
pub fn validate_listen_address(path: &str, root: &SocketRoot) -> io::Result<()> {
    if path.len() > MAX_SOCKET_PATH_BYTES
        || path.len() <= root.len()
        || !path.starts_with(root.as_str())
        || pipe_segment(path).is_none()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid pipe name",
        ));
    }
    Ok(())
}

/// Retire the pipe name, as unlinking removes a Unix socket: no instance waits any more and the connections it handed out are closed, so the name disappears now and not when the process finally dies.
pub fn remove_listen_address(address: &str) {
    pipe::retire(address);
}

/// Become our own session leader unless already detached: Windows has no sessions to leave, and Hyper starts Keeper detached.
pub fn detach_session() -> io::Result<()> {
    Ok(())
}

/// Read the boot-relative clock in milliseconds; it keeps counting through sleep.
pub fn now_ms() -> u64 {
    unsafe { GetTickCount64() }
}

/// Read a process's creation time as a decimal FILETIME.
pub fn process_start(pid: u32) -> io::Result<ProcessStart> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return Err(io::Error::last_os_error());
    }
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    start_of(process.as_raw_handle() as HANDLE)
}

/// Read the creation time of the process we spawned from the handle we own.
pub fn child_start(child: &Child) -> io::Result<ProcessStart> {
    start_of(child.as_raw_handle() as HANDLE)
}

/// Read the creation time of the process a handle names.
fn start_of(process: HANDLE) -> io::Result<ProcessStart> {
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    if unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    Ok(ProcessStart::Windows {
        created: ticks.to_string(),
    })
}

/// Everything the agent started, so it can be stopped together: a Job Object.
pub struct Group {
    job: OwnedHandle,
}

/// Start the command suspended, put it in a new Job Object, then let it run.
pub fn spawn_child(cmd: &mut Command) -> io::Result<(Child, Group)> {
    let mut child = cmd
        .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
        .spawn()?;
    // The job has no limits: closing it, as when Keeper dies, must not end the agent.
    let started = (|| {
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = unsafe { OwnedHandle::from_raw_handle(job) };
        if unsafe {
            AssignProcessToJobObject(
                job.as_raw_handle() as HANDLE,
                child.as_raw_handle() as HANDLE,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        if unsafe { ResumeThread(child.main_thread_handle().as_raw_handle() as HANDLE) } == u32::MAX
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Group { job })
    })();
    match started {
        Ok(group) => Ok((child, group)),
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(error)
        }
    }
}

impl Group {
    /// Windows has no process groups, so descriptors report none.
    pub fn pgid(&self) -> Option<u32> {
        None
    }

    /// End every process in the job at once; Windows has no gentler signal, so the grace period is not used.
    pub fn terminate(&self, _grace: Duration) -> io::Result<()> {
        if unsafe { TerminateJobObject(self.job.as_raw_handle() as HANDLE, 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

/// Stop an agent whose launch failed after it started: the whole job, not just the leader.
pub fn abandon(child: &mut Child, group: &Group) -> io::Result<()> {
    group.terminate(Duration::ZERO)?;
    let _ = child.wait();
    Ok(())
}

/// The signal that ended a process: Windows has none.
pub fn exit_signal(_status: &ExitStatus) -> Option<String> {
    None
}

/// How strongly to lock a file.
pub enum Lock {
    Shared,
    Exclusive,
}

/// Take the lock without waiting; it is released when the file is closed.
pub fn lock_file(file: &File, lock: Lock) -> io::Result<()> {
    // One byte far past the end of the file: Windows locks are mandatory, and
    // locking real content would block the writer's own marker and reads.
    let mut at: OVERLAPPED = unsafe { std::mem::zeroed() };
    at.Anonymous.Anonymous.OffsetHigh = 1 << 30;
    let flags = LOCKFILE_FAIL_IMMEDIATELY
        | match lock {
            Lock::Shared => 0,
            Lock::Exclusive => LOCKFILE_EXCLUSIVE_LOCK,
        };
    if unsafe { LockFileEx(file.as_raw_handle() as HANDLE, flags, 0, 1, 0, &mut at) } == 0 {
        let error = io::Error::last_os_error();
        // Held elsewhere: the same answer flock gives without waiting.
        if error.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        return Err(error);
    }
    Ok(())
}

/// Open a file so every write lands at its end. An append-only handle may not
/// be flushed or truncated, so this one has full write access and is kept at
/// the end by hand.
pub fn open_append(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    let mut file = options
        .append(true)
        .access_mode(FILE_GENERIC_WRITE)
        .open(path)?;
    file.seek(SeekFrom::End(0))?;
    Ok(file)
}

/// Cut a file to the given length; later appends still land at its end.
pub fn truncate(file: &File, length: u64) -> io::Result<()> {
    file.set_len(length)?;
    (&*file).seek(SeekFrom::End(0))?;
    Ok(())
}

/// Make a file's data durable.
pub fn sync_file(file: &File) -> io::Result<()> {
    file.sync_all()
}

/// Make a directory's entries durable: NTFS journals metadata, so there is nothing to do.
pub fn sync_dir(_directory: &Path) -> io::Result<()> {
    Ok(())
}

/// Create files readable only by the user: the profile folder's ACL already does that.
pub fn private_file(options: &mut OpenOptions) -> &mut OpenOptions {
    options
}

/// Create directories readable only by the user: the profile folder's ACL already does that.
pub fn private_dir(builder: &mut DirBuilder) -> &mut DirBuilder {
    builder
}

/// Make an existing file readable only by the user: the profile folder's ACL already does that.
pub fn set_private(_file: &File) -> io::Result<()> {
    Ok(())
}

/// Fill the buffer from an exact file offset.
///
/// Unlike pread, seek_read moves the file cursor. That is safe here: the only
/// files read or written by offset are checkpoint files, and nothing else uses
/// their cursor once they exist; segments are only appended to or read by seek.
pub fn read_exact_at(file: &File, mut buffer: &mut [u8], mut offset: u64) -> io::Result<()> {
    while !buffer.is_empty() {
        match file.seek_read(buffer, offset)? {
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            n => {
                buffer = &mut buffer[n..];
                offset += n as u64;
            }
        }
    }
    Ok(())
}

/// Write all the bytes at an exact file offset.
pub fn write_all_at(file: &File, mut bytes: &[u8], mut offset: u64) -> io::Result<()> {
    while !bytes.is_empty() {
        match file.seek_write(bytes, offset)? {
            0 => return Err(io::ErrorKind::WriteZero.into()),
            n => {
                bytes = &bytes[n..];
                offset += n as u64;
            }
        }
    }
    Ok(())
}

/// Say whether the error is the disk being full.
pub fn is_disk_full(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error().map(|code| code as u32),
        Some(ERROR_DISK_FULL | ERROR_HANDLE_DISK_FULL)
    )
}
