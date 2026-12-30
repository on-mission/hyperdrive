//! Canonical v1 keeper protocol. One request per RPC connection at a time.
//! A Watch consumes its connection until EOF. A lease stays on the control
//! connection that acquired it. The socket lives in a private 0700 directory,
//! separate from the session store, and discovery uses the descriptor.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const PROTOCOL_VERSION: u32 = 1;
pub const DESCRIPTOR_FORMAT_VERSION: u16 = 1;
pub const RECORD_FORMAT_VERSION: u16 = 1;
pub const SPAWN_FORMAT_VERSION: u16 = 1;
pub const DESCRIPTOR_FILE: &str = "keeper.json";
pub const RECORD_DIRECTORY: &str = "record";
pub const WRITER_LOCK_FILE: &str = "writer.lock";
pub const CHECKPOINT_FILE: &str = "checkpoint.bin";
pub const DIAGNOSTIC_LOG_MAX_BYTES: u64 = 1024 * 1024;
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_HEADER_BYTES: usize = 64 * 1024;
pub const MAX_SPAWN_HEADER_BYTES: usize = MAX_MESSAGE_BYTES;
/// Body limit, excluding the outer four-byte length.
pub const MAX_FRAME_BYTES: usize = 4 + MAX_HEADER_BYTES + MAX_MESSAGE_BYTES;
/// Darwin's sun_path has 104 bytes including the terminating NUL.
pub const MAX_SOCKET_PATH_BYTES: usize = 103;
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Nonnegative JSON integer with lossless JS representation.
#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd, Serialize, TS)]
pub struct Counter(#[ts(type = "number")] u64);

impl TryFrom<u64> for Counter {
    type Error = &'static str;

    fn try_from(value: u64) -> Result<Self, Self::Error> {
        if value > MAX_SAFE_INTEGER {
            return Err("counter exceeds the safe integer limit");
        }
        Ok(Self(value))
    }
}

impl<'de> Deserialize<'de> for Counter {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::try_from(u64::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

impl From<Counter> for u64 {
    fn from(value: Counter) -> Self {
        value.0
    }
}

pub type Seq = Counter;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LaunchSpec {
    pub command: String,
    pub args: Vec<String>,
    /// Complete child environment; it replaces, not extends, the keeper environment.
    pub env: std::collections::BTreeMap<String, String>,
    pub cwd: String,
    pub channels: Vec<ChannelSpec>,
}

/// One-shot bootstrap input on a private inherited pipe, never the journal.
/// The parent sends this before the keeper publishes readiness.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SpawnInput {
    pub format_version: u16,
    pub launch: LaunchSpec,
    pub incarnation: String,
    pub session_directory: String,
    // Private per-user directory under the user's TMPDIR.
    pub socket_root: String,
    // Keeper diagnostics, distinct from the child stderr channel.
    pub diagnostic_log: String,
    pub record_cap_bytes: Option<Counter>,
}

/// Bootstrap result on the inherited pipe. Ready is sent only after the
/// child exec succeeds and the descriptor and socket are usable.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[ts(rename_all_fields = "camelCase")]
pub enum SpawnResult {
    Ready {
        descriptor: Descriptor,
    },
    ExecFailed {
        message: String,
        os_error: Option<i32>,
    },
    SetupFailed {
        stage: String,
        message: String,
        os_error: Option<i32>,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ChannelSpec {
    /// Stdio creates stdio#0 and a separate inbound stderr#0 connection.
    Stdio { id: String },
    /// A local listen address: a Unix socket path, or a Windows pipe name
    /// (`\\.\pipe\…`). The host allocates a fresh one for each agent
    /// process/incarnation.
    UnixListen { id: String, path: String },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[ts(rename_all_fields = "camelCase")]
pub enum Request {
    /// Bootstrap across wire versions. Returns identity without requiring a
    /// host version. Old hosts can read protocolVersion and decline to proceed.
    Identify,
    /// Inclusive. A dedicated read-only connection, independent of the lease.
    Watch {
        from: Seq,
    },
    /// A strictly greater epoch. A valid Identify is required first, and the
    /// connection then supplies its chosen version on Acquire. The keeper
    /// trusts local cooperating clients to have taken the host store lock.
    Acquire {
        epoch: Counter,
        protocol_version: u32,
    },
    // Every operation below requires the current epoch AND its owning control
    // connection. Disconnect revokes only that connection's lease.
    Release {
        epoch: Counter,
    },
    Write {
        epoch: Counter,
        connection: String,
        op_id: String,
        #[serde(with = "crate::wire::raw")]
        #[ts(type = "Uint8Array")]
        bytes: Vec<u8>,
    },
    Note {
        epoch: Counter,
        op_id: String,
        #[serde(with = "crate::wire::raw")]
        #[ts(type = "Uint8Array")]
        bytes: Vec<u8>,
    },
    /// Delete through this durable seq, inclusive. Forget completed opIds
    /// whose first-admission seq is strictly below opIdFloor. Pending ops
    /// always survive. The host pins older live obligations with a lower floor
    /// and does not retry operations it authorized the keeper to forget.
    Ack {
        epoch: Counter,
        through: Seq,
        op_id_floor: Seq,
    },
    Stop {
        epoch: Counter,
        grace_ms: Counter,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[ts(rename_all_fields = "camelCase")]
pub enum Reply {
    Identity { identity: Box<Identity> },
    Watch { item: WatchItem },
    Receipt { receipt: WriteReceipt },
    Noted { seq: Seq },
    Ok,
    Refused { refusal: Refusal },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[ts(rename_all_fields = "camelCase")]
pub enum WatchItem {
    Entry {
        entry: Entry,
    },
    Durable {
        seq: Option<Seq>,
        mono_now_ms: Counter,
    },
    Gap {
        first_seq: Seq,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum StallReason {
    RecordCap,
    DiskFull,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub protocol_version: u32,
    pub keeper_version: String,
    pub incarnation: String,
    pub keeper: ProcessIdentity,
    pub child: Option<ChildIdentity>,
    pub clock: Clock,
    pub first_seq: Seq,
    pub durable_seq: Option<Seq>,
    pub mono_now_ms: Counter,
    pub max_epoch_seen: Counter,
    pub writer_epoch: Option<Counter>,
    pub connections: Vec<Connection>,
    pub max_message_bytes: u32,
    pub record_bytes: Counter,
    pub record_cap_bytes: Option<Counter>,
    pub stall_reason: Option<StallReason>,
}

/// Versioned JSON in the session directory. Contains no launch environment.
/// The absolute socket path names a short, OS-local private socket directory.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Descriptor {
    pub format_version: u16,
    pub protocol_version: u32,
    pub keeper_version: String,
    pub incarnation: String,
    pub socket_path: String,
    pub keeper: ProcessIdentity,
    pub child: Option<ChildIdentity>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProcessIdentity {
    pub pid: u32,
    /// Exact OS birth identity. No time-zone conversion or JS rounding.
    pub started_at: ProcessStart,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ChildIdentity {
    pub pid: u32,
    /// The process group id on macOS and Linux; Windows has no process group.
    pub pgid: Option<u32>,
    pub started_at: ProcessStart,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[ts(rename_all_fields = "camelCase")]
pub enum ProcessStart {
    /// proc_pidinfo start timeval, using decimal seconds and integer micros.
    Macos { unix_seconds: String, micros: u32 },
    /// /proc starttime ticks and boot ID, so reboots cannot alias an identity.
    Linux { boot_id: String, ticks: String },
    /// GetProcessTimes creation time as a decimal FILETIME.
    Windows { created: String },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
pub enum Clock {
    #[serde(rename = "CLOCK_MONOTONIC")]
    Monotonic,
    #[serde(rename = "CLOCK_BOOTTIME")]
    Boottime,
    /// Milliseconds since boot, which keep counting through sleep.
    #[serde(rename = "GetTickCount64")]
    Windows,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    pub state: ConnectionState,
    /// Accepted operations awaiting a terminal outcome, including in-flight IO.
    pub queued: u32,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ConnectionState {
    Open,
    Closed,
    Broken,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WriteReceipt {
    pub op_id: String,
    /// Out seq of this attempt. Retries after NotWritten append another Out.
    pub seq: Seq,
    pub state: ReceiptState,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ReceiptState {
    /// Durably admitted. Still pending while the keeper that accepted it lives.
    Queued,
    Done {
        outcome: WriteOutcome,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(
    tag = "code",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[ts(rename_all_fields = "camelCase")]
pub enum Refusal {
    IncompatibleProtocol { keeper: u32 },
    NotIdentified,
    LeaseRequired,
    StaleEpoch { max_epoch_seen: Counter },
    OpIdConflict,
    MessageTooLarge { max_message_bytes: u32 },
    NoSuchConnection,
    ConnectionClosed,
    ConnectionBroken,
    Stalled { reason: StallReason },
    AckPastDurable { durable: Option<Seq> },
    InvalidOpIdFloor { minimum: Seq, maximum: Seq },
    ReplayUnavailable { first_seq: Seq },
    ChildExited,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Stamp {
    pub seq: Seq,
    pub format_version: u16,
    pub wall_ms: Counter,
    pub mono_ms: Counter,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum Direction {
    In,
    Out,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum WriteOutcome {
    Written,
    /// Durable proof that zero bytes crossed. Only this outcome permits retry.
    NotWritten,
    /// A prefix crossed. The connection is broken and must accept no more bytes.
    Partial,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
#[ts(rename_all_fields = "camelCase")]
pub enum Entry {
    Bytes {
        stamp: Stamp,
        connection: String,
        dir: Direction,
        op_id: Option<String>,
        #[serde(with = "crate::wire::raw")]
        #[ts(type = "Uint8Array")]
        bytes: Vec<u8>,
    },
    /// Missing outcome is pending on the original live keeper, otherwise unknown.
    WriteOutcome {
        stamp: Stamp,
        op_id: String,
        attempt_seq: Seq,
        outcome: WriteOutcome,
    },
    Note {
        stamp: Stamp,
        op_id: String,
        #[serde(with = "crate::wire::raw")]
        #[ts(type = "Uint8Array")]
        bytes: Vec<u8>,
    },
    ConnectionOpened {
        stamp: Stamp,
        connection: String,
    },
    ConnectionClosed {
        stamp: Stamp,
        connection: String,
    },
    ConnectionBroken {
        stamp: Stamp,
        connection: String,
    },
    Exit {
        stamp: Stamp,
        code: Option<i32>,
        signal: Option<String>,
    },
}

/// Generate a single import-free module from the canonical wire types.
pub fn typescript() -> String {
    let mut output = format!(
        "// Generated by hyper-keeper generate-types. Do not edit.\n\
         // Logical messages. Wire frames put byte payloads after the JSON header.\n\
         export const PROTOCOL_VERSION = {PROTOCOL_VERSION}\n\
         export const DESCRIPTOR_FORMAT_VERSION = {DESCRIPTOR_FORMAT_VERSION}\n\
         export const RECORD_FORMAT_VERSION = {RECORD_FORMAT_VERSION}\n\
         export const SPAWN_FORMAT_VERSION = {SPAWN_FORMAT_VERSION}\n\
         export const MAX_MESSAGE_BYTES = {MAX_MESSAGE_BYTES}\n\
         export const MAX_HEADER_BYTES = {MAX_HEADER_BYTES}\n\
         export const MAX_SPAWN_HEADER_BYTES = {MAX_SPAWN_HEADER_BYTES}\n\
         export const MAX_FRAME_BYTES = {MAX_FRAME_BYTES}\n\
         export const MAX_SOCKET_PATH_BYTES = {MAX_SOCKET_PATH_BYTES}\n\n"
    );
    for declaration in [
        Counter::decl(),
        LaunchSpec::decl(),
        SpawnInput::decl(),
        SpawnResult::decl(),
        ChannelSpec::decl(),
        Request::decl(),
        Reply::decl(),
        WatchItem::decl(),
        StallReason::decl(),
        Identity::decl(),
        Descriptor::decl(),
        ProcessIdentity::decl(),
        ChildIdentity::decl(),
        ProcessStart::decl(),
        Clock::decl(),
        Connection::decl(),
        ConnectionState::decl(),
        WriteReceipt::decl(),
        ReceiptState::decl(),
        Refusal::decl(),
        Stamp::decl(),
        Direction::decl(),
        WriteOutcome::decl(),
        Entry::decl(),
    ] {
        output.push_str("export ");
        output.push_str(&declaration);
        output.push_str("\n\n");
    }
    output.push_str("export type Seq = Counter\n");
    output
}

#[cfg(test)]
mod tests {
    #[test]
    fn typescript_is_current() {
        let generated = super::typescript();
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../packages/hyper/src/keeper/protocol.gen.ts"
        );
        assert_eq!(
            std::fs::read_to_string(path).expect("read generated TypeScript"),
            generated,
            "regenerate with hyper-keeper generate-types"
        );
    }
}
