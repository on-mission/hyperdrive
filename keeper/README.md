# Keeper v1 transport

The canonical protocol and descriptor types are in [src/protocol.rs](src/protocol.rs). From the repository root, regenerate the session-layer types with:

```sh
cargo run --quiet --manifest-path keeper/Cargo.toml -- generate-types > packages/hyper/src/keeper/protocol.gen.ts
```

## Socket protocol

Each frame starts with a four-byte unsigned big-endian body length. The body contains a four-byte big-endian JSON header length, then that many UTF-8 JSON bytes, then the raw payload. The body length includes the header-length word. Byte-bearing variants encode a JSON `"bytes": null` placeholder. The logical message returned by the decoder has the actual payload in `bytes`, including a zero-length array when appropriate. Metadata-only variants cannot carry a payload. Limits are 64 KiB for the JSON header and 64 MiB for raw payload. Counters are integers in the JavaScript safe range.

A control connection has at most one request awaiting a reply. Watch runs on its own connection and streams `Reply::Watch` until it closes. Identify is version-independent and returns the keeper version. Hosts that do not support it can stop before issuing version-specific requests. Acquire confirms the agreed version. Each new acquisition strictly advances the persisted maximum epoch. Subsequent mutations require the granted epoch on its owning connection. Local clients cooperate with Hyper's store lock. The keeper checks the connection and epoch.

Releasing the lease or disconnecting leaves the agent running. A later host can take ownership with a new epoch.

Place control and tool sockets in a private 0700 directory under a private per-user directory rooted at $TMPDIR, independent of the store path. Use at most 103 path bytes on Unix for Darwin compatibility. A descriptor in the session directory records the absolute control socket path and atomic process identities, with no launch environment. macOS birth time uses decimal Unix seconds and integer microseconds. Linux uses decimal start ticks plus the boot ID. Process-group facts are advisory.

Each accepted write receipt identifies an attempt by its outbound seq. While its original keeper is alive, an accepted write with no durable outcome is pending. After that keeper is lost, missing evidence means unknown. A durable zero-byte failure permits retry of the same opId and payload identity. A partial write breaks the connection. Reclaim completed receipts below the host's independent opId floor. Hosts must keep that floor behind unresolved obligations and refrain from retrying operations they authorized the keeper to forget.

## On disk

A journal segment contains entry frames, each followed by its first-admission seq (eight-byte big-endian) and a CRC32 over the frame and that seq. The private first-admission field keeps an expired operation from reappearing as a new receipt when a later retry remains in replay. A 64 MiB payload occupies a dedicated segment when it exceeds the normal segment size.

The writer holds the exclusive lock on `writer.lock`. `checkpoint.bin` contains two fixed, checksummed slots with monotonic generations. The active slot records the synced segment and exclusive byte end, next seq, logical read and receipt floors, first retained segment, and maximum granted epoch. The writer syncs segment data and any new directory entry before publishing a new slot. Recovery validates the committed prefix and discards all bytes and later segment files beyond it, including complete frames. Damage inside the committed prefix is a hard error. Losing the checkpoint of an existing incarnation is a hard error, including after ack-all.

Offline readers sample the checkpoint under a shared lock and never truncate. A live writer supplies a snapshot of its last published cut. A snapshot whose segment is reclaimed during a read returns a `Reclaimed` error and may already have yielded earlier entries.

Only `Admission::Accepted` authorizes a new vendor write. Deduplication compares the full original payload and the connection and operation kind. An admission data-sync failure may be reported as NotWritten only after the journal commits both the attempted Out and its zero-byte outcome. If that evidence cannot be stored, the operation is unadmitted or the checkpoint is uncertain. A committed Out without an outcome is unknown after keeper loss, even if the failed call might never have dispatched. An uncertain checkpoint requires reopen before any further admission. Live writer integration must quiesce outstanding vendor writes before reopening.

Ack syncs its slot before unlinking covered segments. Receipt origins are retained independently of the public read floor. A pending attempt prevents the receipt floor advancing past its first admission. A fixed checkpoint and a 256 KiB allocated reserve let ack retry on ENOSPC without allocating a new metadata file. Reclaim is limited to whole segments below both floors. If the reserve cannot cover an allocation, or the filesystem refuses metadata operations, ack can still fail safely. The implementation does not claim unconditional progress on every full or copy-on-write filesystem.

The binary supplies the schema, codec, journal and a macOS normal-path transport server. It owns the child process group, records stdio and stderr, and serves watch and lease-bound writes.

## Durability choice and bootstrap

The journal uses plain libc `fsync`, not macOS `F_FULLFSYNC`. This is substantially faster, but power-loss guarantees depend on the filesystem and hardware honoring fsync; it is not a claim of hardware cache flush. `LaunchSpec.env` is the complete child environment, replacing the keeper environment. Stdio launch includes the separate inbound `stderr#0` stream. The binary accepts `--bootstrap-fd <fd>` for a private inherited bidirectional Unix socket, receives `SpawnInput`, and returns `SpawnResult::Ready` only after exec succeeds and descriptor/socket publication, or `ExecFailed` on exec failure. Diagnostics go to the explicitly provided log path, not the child protocol. The host allocates a new tool socket path for every agent process, including each restart; the keeper does not reuse a prior incarnation's path.

Bootstrap is versioned and uses the same frame codec as the control socket. It carries the initial record cap, and can report `SetupFailed` separately from `ExecFailed`. The planned layout is `<session>/keeper.json` for the descriptor, `<session>/record/<incarnation>/writer.lock` for the writer lock and `<session>/record/<incarnation>/checkpoint.bin` for the fixed-slot checkpoint. A tool socket must have an absolute path no longer than 103 bytes with a resolved parent under the private socket root; `stderr` is reserved. The child command must be absolute. Diagnostic log bounding, runtime record-cap enforcement, full-disk and rare crash recovery behavior are deferred. `set-record-cap` records the requested value but does not enforce it in this normal-path implementation.

Deferred: an agent descendant can connect to a tool socket after the agent exits, causing a connection-opened record after the exit entry. Stop accepting tool connections after agent exit when that lifecycle is hardened.

In eight simultaneous full server-test processes, one bootstrap pipe returned EOF before `Ready`; its cause was not established. This load is outside the normal test lane and remains to be investigated if it recurs.
