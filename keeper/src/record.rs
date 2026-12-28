//! The published checkpoint is the admission boundary. A checksummed entry
//! outside that boundary is speculative, even if the whole frame survived.
mod checkpoint;

use std::{
    collections::HashMap,
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use crate::{
    os::{self, Lock},
    protocol::{
        Counter, Direction, Entry, ReceiptState, Refusal, Seq, Stamp, WriteOutcome, WriteReceipt,
        CHECKPOINT_FILE, MAX_FRAME_BYTES, RECORD_FORMAT_VERSION, WRITER_LOCK_FILE,
    },
    wire,
};
use checkpoint::{Checkpoint, Cut};

const SEGMENT_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Copy)]
struct Segment {
    start: Seq,
    end: Seq,
    bytes: u64,
}

#[derive(Clone, Copy)]
struct Location {
    segment: Seq,
    offset: u64,
}

struct Operation {
    origin: Seq,
    bytes_at: Location,
    latest: Seq,
    // None is live pending until keeper loss; upon reopening it is unknown.
    state: OperationState,
}

enum OperationState {
    Pending,
    Unknown,
    Done(WriteOutcome),
    Note,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Admission {
    /// Durable Out published. The caller may now queue this attempt, once.
    Accepted(WriteReceipt),
    /// Already admitted, or the new attempt was durably recorded NotWritten.
    Existing(WriteReceipt),
    /// An older keeper admitted the operation and left no outcome.
    Unknown { seq: Seq },
}

#[derive(Debug)]
pub struct Reclaimed {
    pub first_seq: Seq,
}

impl fmt::Display for Reclaimed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "record range was reclaimed (first seq {})",
            u64::from(self.first_seq)
        )
    }
}
impl std::error::Error for Reclaimed {}

pub struct Record {
    _lock: File,
    directory: PathBuf,
    checkpoint_file: File,
    published: Checkpoint,
    segments: Vec<Segment>,
    reclaimable: Vec<Segment>,
    next: Seq,
    active: Option<File>,
    ops: HashMap<String, Operation>,
    // The inactive slot may already contain a complete newer cut. Until
    // reopen, neither truncate to the old cut nor publish another mutation.
    ambiguous: bool,
}

/// Read-only snapshot. Offline open samples under a shared writer lock.
/// A live keeper can instead clone its known-published cut with Record::reader.
pub struct RecordReader {
    directory: PathBuf,
    published: Checkpoint,
    starts: Vec<Seq>,
}

/// Per-watcher location within a published record. The first seek scans once;
/// later snapshots continue from the last byte already delivered.
pub struct ReplayCursor {
    next: Seq,
    location: Option<(Seq, u64)>,
    decoded: u64,
}
impl ReplayCursor {
    pub fn new(from: Seq) -> Self {
        Self {
            next: from,
            location: None,
            decoded: 0,
        }
    }
    pub fn next_seq(&self) -> Seq {
        self.next
    }
    /// Number of entries decoded, useful for verifying linear replay work.
    pub fn decoded_entries(&self) -> u64 {
        self.decoded
    }
}

impl RecordReader {
    pub fn open(directory: impl AsRef<Path>) -> io::Result<Self> {
        let directory = directory.as_ref().to_path_buf();
        let lock = File::open(directory.join(WRITER_LOCK_FILE))?;
        os::lock_file(&lock, Lock::Shared)?;
        let published = checkpoint::read(&File::open(directory.join(CHECKPOINT_FILE))?)?;
        let starts = committed_starts(published, segment_starts(&directory)?)?;
        Ok(Self {
            directory,
            published,
            starts,
        })
    }

    pub fn replay(
        &self,
        from: Seq,
        mut visit: impl FnMut(Entry) -> io::Result<()>,
    ) -> io::Result<()> {
        if from < self.published.first {
            return Err(reclaimed(self.published.first));
        }
        self.scan(from, |entry, _, _| visit(entry)).map(|_| ())
    }

    /// Read a bounded batch from this published snapshot without holding the writer lock.
    pub fn read_batch(
        &self,
        cursor: &mut ReplayCursor,
        limit: usize,
        byte_limit: usize,
    ) -> io::Result<Vec<Entry>> {
        if cursor.next < self.published.first {
            return Err(reclaimed(self.published.first));
        }
        if limit == 0 {
            return Ok(Vec::new());
        }
        let Some(cut) = self.published.cut else {
            return Ok(Vec::new());
        };
        let mut result = Vec::new();
        let mut total = 0usize;
        for (index, &start) in self.starts.iter().enumerate() {
            let end = self
                .starts
                .get(index + 1)
                .copied()
                .unwrap_or(self.published.next);
            if end <= cursor.next {
                continue;
            }
            let path = self.directory.join(segment_name(start));
            let file = match File::open(path) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    let current =
                        checkpoint::read(&File::open(self.directory.join(CHECKPOINT_FILE))?)?;
                    if start < current.retained {
                        return Err(reclaimed(current.first));
                    }
                    return Err(error);
                }
                Err(error) => return Err(error),
            };
            let length = if start == cut.segment {
                cut.offset
            } else {
                file.metadata()?.len()
            };
            let (mut seq, offset) = match cursor.location {
                Some((segment, offset)) if segment == start => (cursor.next, offset),
                _ => (start, 0),
            };
            let mut reader = BufReader::new(file);
            reader.seek(SeekFrom::Start(offset))?;
            while seq < end && reader.stream_position()? < length {
                let before = reader.stream_position()?;
                let (entry, _, size) = read_entry(&mut reader)?;
                validate(&entry, seq)?;
                cursor.decoded += 1;
                let next = advance(seq)?;
                if seq >= cursor.next {
                    if !result.is_empty()
                        && (result.len() >= limit
                            || total.saturating_add(size as usize) > byte_limit)
                    {
                        cursor.location = Some((start, before));
                        return Ok(result);
                    }
                    total = total.saturating_add(size as usize);
                    result.push(entry);
                    cursor.next = next;
                    cursor.location = Some((start, before + size));
                    if result.len() >= limit {
                        return Ok(result);
                    }
                }
                seq = next;
            }
        }
        Ok(result)
    }

    fn scan(
        &self,
        from: Seq,
        mut visit: impl FnMut(Entry, Seq, Location) -> io::Result<()>,
    ) -> io::Result<Vec<Segment>> {
        let Some(cut) = self.published.cut else {
            return Ok(Vec::new());
        };
        let mut segments = Vec::new();
        for (index, &start) in self.starts.iter().enumerate() {
            let end = self
                .starts
                .get(index + 1)
                .copied()
                .unwrap_or(self.published.next);
            if end <= from {
                continue;
            }
            let path = self.directory.join(segment_name(start));
            let file = match File::open(path) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    let current =
                        checkpoint::read(&File::open(self.directory.join(CHECKPOINT_FILE))?)?;
                    if start < current.retained {
                        return Err(reclaimed(current.first));
                    }
                    return Err(invalid("committed segment missing"));
                }
                Err(error) => return Err(error),
            };
            let length = if start == cut.segment {
                cut.offset
            } else {
                file.metadata()?.len()
            };
            let mut reader = BufReader::new(file.take(length));
            let mut cursor = start;
            let mut offset = 0;
            while offset < length {
                let (entry, origin, size) = read_entry(&mut reader)?;
                validate(&entry, cursor)?;
                if cursor >= end {
                    return Err(invalid("committed segment contains extra entries"));
                }
                if cursor >= from {
                    visit(
                        entry,
                        origin,
                        Location {
                            segment: start,
                            offset,
                        },
                    )?;
                }
                offset += size;
                cursor = advance(cursor)?;
            }
            if offset != length || cursor != end {
                return Err(invalid(
                    "committed segment boundary does not match checkpoint",
                ));
            }
            segments.push(Segment {
                start,
                end,
                bytes: length,
            });
        }
        Ok(segments)
    }
}

impl Record {
    pub fn open(directory: impl AsRef<Path>) -> io::Result<Self> {
        let directory = directory.as_ref().to_path_buf();
        match os::private_dir(&mut fs::DirBuilder::new()).create(&directory) {
            Ok(()) => os::sync_dir(parent_directory(&directory))?,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        let mut lock = open_writer_lock(&directory)?;
        os::lock_file(&lock, Lock::Exclusive)?;
        let starts = segment_starts(&directory)?;
        let initializing = lock.metadata()?.len() == 0;
        let fresh = initializing && starts.is_empty() && !directory.join(CHECKPOINT_FILE).exists();
        let checkpoint_file = checkpoint::open(&directory, fresh)?;
        let published = checkpoint::read(&checkpoint_file)?;
        let reader = RecordReader {
            directory: directory.clone(),
            published,
            starts: committed_starts(published, starts.clone())?,
        };
        let mut ops = HashMap::new();
        let segments = reader.scan(published.retained, |entry, origin, at| {
            rebuild(&mut ops, entry, origin, at, published.op_floor)
        })?;
        for op in ops.values_mut() {
            if matches!(op.state, OperationState::Pending) {
                op.state = OperationState::Unknown;
            }
        }

        // The slot might only have reached page cache during an earlier
        // failed fsync. Persist it before any destructive recovery.
        sync_file(&checkpoint_file)?;
        for start in starts {
            if reader.starts.binary_search(&start).is_err() {
                fs::remove_file(directory.join(segment_name(start)))?;
            }
        }
        let active = published
            .cut
            .map(|cut| {
                let file = os::open_append(
                    &mut OpenOptions::new(),
                    &directory.join(segment_name(cut.segment)),
                )?;
                if file.metadata()?.len() != cut.offset {
                    os::truncate(&file, cut.offset)?;
                    sync_file(&file)?;
                }
                Ok::<_, io::Error>(file)
            })
            .transpose()?;
        if initializing {
            // Mark initialization complete before accepting a record or epoch.
            lock.write_all(b"K")?;
            sync_file(&lock)?;
        }
        os::sync_dir(&directory)?;
        Ok(Self {
            _lock: lock,
            directory,
            checkpoint_file,
            published,
            segments,
            reclaimable: Vec::new(),
            next: published.next,
            active,
            ops,
            ambiguous: false,
        })
    }

    pub fn first_seq(&self) -> Seq {
        self.published.first
    }
    pub fn next_seq(&self) -> Seq {
        self.next
    }
    pub fn durable_seq(&self) -> Option<Seq> {
        u64::from(self.published.next)
            .checked_sub(1)
            .map(|value| seq(value).unwrap())
    }
    pub fn op_id_floor(&self) -> Seq {
        self.published.op_floor
    }
    pub fn max_epoch_seen(&self) -> Counter {
        self.published.epoch
    }
    pub fn record_bytes(&self) -> u64 {
        self.segments
            .iter()
            .chain(&self.reclaimable)
            .map(|segment| segment.bytes)
            .sum()
    }

    pub fn persist_epoch(&mut self, epoch: Counter) -> io::Result<Result<(), Refusal>> {
        self.check_usable()?;
        if epoch <= self.published.epoch {
            return Ok(Err(Refusal::StaleEpoch {
                max_epoch_seen: self.published.epoch,
            }));
        }
        let updated = Checkpoint {
            epoch,
            ..self.published
        };
        self.publish_metadata(updated, false)?;
        Ok(Ok(()))
    }

    pub fn reader(&self) -> RecordReader {
        let cut = self.published.cut.map(|cut| cut.segment);
        RecordReader {
            directory: self.directory.clone(),
            published: self.published,
            starts: self
                .segments
                .iter()
                .map(|segment| segment.start)
                .filter(|start| cut.is_some_and(|last| *start <= last))
                .collect(),
        }
    }

    pub fn replay(&self, from: Seq, visit: impl FnMut(Entry) -> io::Result<()>) -> io::Result<()> {
        self.reader().replay(from, visit)
    }

    /// Inbound/control events may batch. Use the dedicated admission and
    /// outcome methods for entries that change the operation index.
    pub fn append(&mut self, entry: &mut Entry) -> io::Result<()> {
        if matches!(
            entry,
            Entry::Bytes {
                dir: Direction::Out,
                ..
            } | Entry::Note { .. }
                | Entry::WriteOutcome { .. }
        ) {
            return Err(invalid("operation entry requires the admission API"));
        }
        let origin = stamp(entry).seq;
        if matches!(entry, Entry::Exit { .. }) {
            self.append_committed(entry, origin)?;
        } else {
            self.write_entry(entry, origin)?;
        }
        Ok(())
    }

    pub fn sync(&mut self) -> io::Result<Option<Seq>> {
        self.sync_tail().map_err(SyncFailure::into_io)?;
        Ok(self.durable_seq())
    }

    /// Validate identity byte-for-byte against immutable journal storage.
    /// Old unknown and partial attempts never authorize vendor IO again.
    pub fn admit_write(&mut self, entry: &mut Entry) -> io::Result<Result<Admission, Refusal>> {
        self.check_usable()?;
        let Entry::Bytes {
            dir: Direction::Out,
            op_id: Some(id),
            ..
        } = entry
        else {
            return Err(invalid("expected an outbound entry with op id"));
        };
        let id = id.clone();
        let attempt = stamp(entry).seq;
        let origin = if let Some(op) = self.ops.get(&id) {
            if !self.same_payload(entry, op.bytes_at)? {
                return Ok(Err(Refusal::OpIdConflict));
            }
            match &op.state {
                OperationState::Unknown => return Ok(Ok(Admission::Unknown { seq: op.latest })),
                OperationState::Pending => {
                    return Ok(Ok(Admission::Existing(receipt(
                        id,
                        op.latest,
                        ReceiptState::Queued,
                    ))))
                }
                OperationState::Done(outcome) if *outcome != WriteOutcome::NotWritten => {
                    return Ok(Ok(Admission::Existing(receipt(
                        id,
                        op.latest,
                        ReceiptState::Done {
                            outcome: outcome.clone(),
                        },
                    ))))
                }
                OperationState::Done(_) => op.origin,
                OperationState::Note => unreachable!("payload kind was compared"),
            }
        } else {
            attempt
        };
        let at = self.write_entry(entry, origin)?;
        let state = match self.sync_tail() {
            Ok(()) => OperationState::Pending,
            Err(SyncFailure::Data(error)) => {
                // Dispatch was impossible. Roll back this frame (preserving
                // older buffered inbound), then try to publish an Out and
                // its NotWritten together. No receipt if storage is lost.
                self.rollback(at, attempt)?;
                if let Err(retry_error) = self.publish_not_written(entry, &id, origin) {
                    if self.ambiguous {
                        return Err(retry_error);
                    }
                    return Err(error);
                }
                OperationState::Done(WriteOutcome::NotWritten)
            }
            Err(SyncFailure::Checkpoint(error)) => return Err(error),
        };
        let answer = match &state {
            OperationState::Pending => {
                Admission::Accepted(receipt(id.clone(), attempt, ReceiptState::Queued))
            }
            OperationState::Done(outcome) => Admission::Existing(receipt(
                id.clone(),
                attempt,
                ReceiptState::Done {
                    outcome: outcome.clone(),
                },
            )),
            _ => unreachable!(),
        };
        let bytes_at = self.ops.get(&id).map_or(at, |op| op.bytes_at);
        self.ops.insert(
            id,
            Operation {
                origin,
                bytes_at,
                latest: attempt,
                state,
            },
        );
        Ok(Ok(answer))
    }

    pub fn admit_note(&mut self, entry: &mut Entry) -> io::Result<Result<Seq, Refusal>> {
        self.check_usable()?;
        let Entry::Note { op_id, .. } = entry else {
            return Err(invalid("expected note"));
        };
        let id = op_id.clone();
        if let Some(op) = self.ops.get(&id) {
            return if self.same_payload(entry, op.bytes_at)? {
                Ok(Ok(op.latest))
            } else {
                Ok(Err(Refusal::OpIdConflict))
            };
        }
        let origin = stamp(entry).seq;
        let bytes_at = self.append_committed(entry, origin)?;
        self.ops.insert(
            id,
            Operation {
                origin,
                bytes_at,
                latest: origin,
                state: OperationState::Note,
            },
        );
        Ok(Ok(origin))
    }

    /// Persist evidence returned by the vendor writer. On failure the caller
    /// may retry storing that evidence, but must not retry the vendor write.
    pub fn finish_write(&mut self, entry: &mut Entry) -> io::Result<()> {
        self.check_usable()?;
        let Entry::WriteOutcome {
            op_id,
            attempt_seq,
            outcome,
            ..
        } = entry
        else {
            return Err(invalid("expected write outcome"));
        };
        let id = op_id.clone();
        let outcome = outcome.clone();
        let op = self
            .ops
            .get(&id)
            .ok_or_else(|| invalid("outcome has no operation"))?;
        if op.latest != *attempt_seq || !matches!(op.state, OperationState::Pending) {
            return Err(invalid("outcome is not for the pending attempt"));
        }
        self.append_committed(entry, op.origin)?;
        self.ops.get_mut(&id).unwrap().state = OperationState::Done(outcome);
        Ok(())
    }

    /// Advance the public replay and receipt floors independently. A failed
    /// metadata update leaves the previous in-memory cut usable. No files
    /// below a new floor are removed until the checkpoint sync succeeds.
    pub fn ack(&mut self, through: Seq, op_id_floor: Seq) -> io::Result<Result<(), Refusal>> {
        self.check_usable()?;
        let durable = self.durable_seq();
        if durable.is_none_or(|durable| through > durable) {
            return Ok(Err(Refusal::AckPastDurable { durable }));
        }
        let first = self.published.first.max(advance(through)?);
        let max_floor = self
            .ops
            .values()
            .filter(|op| matches!(op.state, OperationState::Pending))
            .map(|op| op.origin)
            .min()
            .map_or(first, |pending| first.min(pending));
        if op_id_floor < self.published.op_floor || op_id_floor > max_floor {
            return Ok(Err(Refusal::InvalidOpIdFloor {
                minimum: self.published.op_floor,
                maximum: max_floor,
            }));
        }

        let discard_before = first.min(op_id_floor);
        let retained = self
            .segments
            .iter()
            .find(|segment| segment.end > discard_before)
            .map_or(self.published.next, |segment| {
                segment.start.min(self.published.next)
            });
        let cut = self.published.cut.filter(|cut| cut.segment >= retained);
        let updated = Checkpoint {
            first,
            op_floor: op_id_floor,
            retained,
            cut,
            ..self.published
        };
        self.publish_metadata(updated, true)?;
        self.ops.retain(|_, op| op.origin >= op_id_floor);
        let retired = self
            .segments
            .partition_point(|segment| segment.start < retained);
        self.reclaimable.extend(self.segments.drain(..retired));
        if self.segments.is_empty() {
            self.active = None;
        }
        self.reclaim()?;
        Ok(Ok(()))
    }

    fn publish_metadata(&mut self, next: Checkpoint, reclaim: bool) -> io::Result<()> {
        self.published = checkpoint::publish(
            &self.checkpoint_file,
            &self.directory,
            self.published,
            next,
            reclaim,
        )?;
        Ok(())
    }

    fn reclaim(&mut self) -> io::Result<()> {
        let mut removed = false;
        while let Some(segment) = self.reclaimable.last() {
            fault(Fault::Unlink)?;
            match fs::remove_file(self.directory.join(segment_name(segment.start))) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            self.reclaimable.pop();
            removed = true;
        }
        os::sync_dir(&self.directory)?;
        if removed {
            // Refill opportunistically; the ack itself already committed.
            let _ = checkpoint::reserve(&self.directory);
        }
        Ok(())
    }

    fn same_payload(&self, entry: &Entry, location: Location) -> io::Result<bool> {
        let mut file = File::open(self.directory.join(segment_name(location.segment)))?;
        file.seek(SeekFrom::Start(location.offset))?;
        let (old, _, _) = read_entry(&mut BufReader::new(file))?;
        Ok(match (entry, old) {
            (
                Entry::Bytes {
                    connection, bytes, ..
                },
                Entry::Bytes {
                    connection: old_connection,
                    bytes: old_bytes,
                    ..
                },
            ) => *connection == old_connection && *bytes == old_bytes,
            (
                Entry::Note { bytes, .. },
                Entry::Note {
                    bytes: old_bytes, ..
                },
            ) => *bytes == old_bytes,
            _ => false,
        })
    }

    fn write_entry(&mut self, entry: &mut Entry, origin: Seq) -> io::Result<Location> {
        self.check_usable()?;
        validate(entry, self.next)?;
        let next = advance(self.next)?;
        let frame = encode_record(entry, origin)?;
        // A large frame has a dedicated segment. It never spans segment files.
        if self.segments.last().is_none_or(|segment| {
            segment.bytes != 0 && segment.bytes + frame.len() as u64 > SEGMENT_BYTES
        }) {
            self.rotate()?;
        }
        let segment = self.segments.last_mut().unwrap();
        let file = self.active.as_mut().unwrap();
        let at = Location {
            segment: segment.start,
            offset: segment.bytes,
        };
        if let Err(error) = file.write_all(&frame) {
            self.ambiguous = os::truncate(file, segment.bytes).is_err();
            return Err(error);
        }
        segment.bytes += frame.len() as u64;
        segment.end = next;
        self.next = next;
        Ok(at)
    }

    fn append_committed(&mut self, entry: &mut Entry, origin: Seq) -> io::Result<Location> {
        let previous = self.next;
        let at = self.write_entry(entry, origin)?;
        match self.sync_tail() {
            Ok(()) => Ok(at),
            Err(SyncFailure::Data(error)) => {
                self.rollback(at, previous)?;
                Err(error)
            }
            Err(SyncFailure::Checkpoint(error)) => Err(error),
        }
    }

    fn publish_not_written(&mut self, entry: &mut Entry, id: &str, origin: Seq) -> io::Result<()> {
        let attempt = self.next;
        let mut outcome_stamp = stamp(entry).clone();
        outcome_stamp.seq = advance(attempt)?;
        let next = advance(outcome_stamp.seq)?;
        let mut outcome = Entry::WriteOutcome {
            stamp: outcome_stamp,
            op_id: id.to_owned(),
            attempt_seq: attempt,
            outcome: WriteOutcome::NotWritten,
        };
        // Keep the pair in the same speculative segment, even for a 64 MiB
        // attempt. Rotation would commit the Out separately.
        let frame = encode_record(&mut outcome, origin)?;
        let at = self.write_entry(entry, origin)?;
        let active = self.active.as_mut().unwrap();
        if let Err(error) = active.write_all(&frame) {
            self.rollback(at, attempt)?;
            return Err(error);
        }
        let segment = self.segments.last_mut().unwrap();
        segment.bytes += frame.len() as u64;
        segment.end = next;
        self.next = next;
        match self.sync_tail() {
            Ok(()) => Ok(()),
            Err(SyncFailure::Data(error)) => {
                self.rollback(at, attempt)?;
                Err(error)
            }
            Err(SyncFailure::Checkpoint(error)) => Err(error),
        }
    }

    fn rollback(&mut self, at: Location, previous: Seq) -> io::Result<()> {
        let segment = self.segments.last_mut().unwrap();
        debug_assert_eq!(segment.start, at.segment);
        if let Err(error) = os::truncate(self.active.as_ref().unwrap(), at.offset) {
            self.ambiguous = true;
            return Err(error);
        }
        segment.bytes = at.offset;
        segment.end = previous;
        self.next = previous;
        Ok(())
    }

    fn sync_tail(&mut self) -> Result<(), SyncFailure> {
        self.check_usable().map_err(SyncFailure::Checkpoint)?;
        if self.next == self.published.next {
            return Ok(());
        }
        let segment = self.segments.last().unwrap();
        fault(Fault::DataSync)
            .and_then(|()| sync_file(self.active.as_ref().unwrap()))
            .map_err(SyncFailure::Data)?;
        let cut = Cut {
            segment: segment.start,
            offset: segment.bytes,
        };
        let state = Checkpoint {
            next: self.next,
            cut: Some(cut),
            ..self.published
        };
        if let Err(error) = self.publish_metadata(state, false) {
            self.ambiguous = true;
            return Err(SyncFailure::Checkpoint(error));
        }
        Ok(())
    }

    fn rotate(&mut self) -> io::Result<()> {
        self.sync()?;
        let path = self.directory.join(segment_name(self.next));
        let file = os::open_append(os::private_file(OpenOptions::new().create_new(true)), &path)?;
        if let Err(error) = fault(Fault::RotateSync).and_then(|()| os::sync_dir(&self.directory)) {
            self.ambiguous = fs::remove_file(path).is_err();
            return Err(error);
        }
        self.active = Some(file);
        self.segments.push(Segment {
            start: self.next,
            end: self.next,
            bytes: 0,
        });
        Ok(())
    }

    fn check_usable(&self) -> io::Result<()> {
        if self.ambiguous {
            Err(io::Error::other(
                "reopen journal to resolve uncertain checkpoint",
            ))
        } else {
            Ok(())
        }
    }
}

enum SyncFailure {
    Data(io::Error),
    Checkpoint(io::Error),
}

impl SyncFailure {
    fn into_io(self) -> io::Error {
        match self {
            Self::Data(error) | Self::Checkpoint(error) => error,
        }
    }
}

fn receipt(op_id: String, seq: Seq, state: ReceiptState) -> WriteReceipt {
    WriteReceipt { op_id, seq, state }
}

fn rebuild(
    ops: &mut HashMap<String, Operation>,
    entry: Entry,
    origin: Seq,
    at: Location,
    floor: Seq,
) -> io::Result<()> {
    let current = stamp(&entry).seq;
    if origin > current {
        return Err(invalid("operation origin follows its record entry"));
    }
    if origin < floor {
        return Ok(());
    }
    match entry {
        Entry::Bytes {
            dir: Direction::Out,
            op_id: Some(id),
            ..
        } => {
            if current == origin {
                if ops.contains_key(&id) {
                    return Err(invalid("duplicate operation origin"));
                }
                ops.insert(
                    id,
                    Operation {
                        origin,
                        bytes_at: at,
                        latest: current,
                        state: OperationState::Pending,
                    },
                );
            } else {
                let op = ops
                    .get_mut(&id)
                    .ok_or_else(|| invalid("retry has no retained origin"))?;
                if op.origin != origin
                    || !matches!(op.state, OperationState::Done(WriteOutcome::NotWritten))
                {
                    return Err(invalid("retry did not follow a zero-byte outcome"));
                }
                op.latest = current;
                op.state = OperationState::Pending;
            }
        }
        Entry::Note { op_id, .. } => {
            if current != origin || ops.contains_key(&op_id) {
                return Err(invalid("invalid note origin"));
            }
            ops.insert(
                op_id,
                Operation {
                    origin,
                    bytes_at: at,
                    latest: origin,
                    state: OperationState::Note,
                },
            );
        }
        Entry::WriteOutcome {
            op_id,
            attempt_seq,
            outcome,
            ..
        } => {
            let op = ops
                .get_mut(&op_id)
                .ok_or_else(|| invalid("outcome has no retained origin"))?;
            if op.origin != origin
                || op.latest != attempt_seq
                || !matches!(op.state, OperationState::Pending)
            {
                return Err(invalid("invalid outcome attempt"));
            }
            op.state = OperationState::Done(outcome);
        }
        Entry::Bytes {
            dir: Direction::Out,
            op_id: None,
            ..
        } => return Err(invalid("out entry has no op id")),
        _ if current == origin => {}
        _ => return Err(invalid("unexpected operation origin")),
    }
    Ok(())
}

/// First-admission sequence precedes the checksum. It is deliberately private
/// disk metadata, so surviving attempts below the op floor cannot resurrect an
/// expired receipt when a later retry still occupies a replay segment.
fn encode_record(entry: &mut Entry, origin: Seq) -> io::Result<Vec<u8>> {
    let mut frame = Vec::new();
    wire::encode(&mut frame, entry)?;
    frame.extend_from_slice(&u64::from(origin).to_be_bytes());
    frame.extend_from_slice(&crc32fast::hash(&frame).to_be_bytes());
    Ok(frame)
}

fn read_entry(reader: &mut impl Read) -> io::Result<(Entry, Seq, u64)> {
    let mut prefix = [0; 4];
    reader.read_exact(&mut prefix)?;
    let length = u32::from_be_bytes(prefix) as usize;
    if !(5..=MAX_FRAME_BYTES).contains(&length) {
        return Err(invalid("invalid committed journal frame length"));
    }
    let mut packed = vec![0; 4 + length + 8];
    packed[..4].copy_from_slice(&prefix);
    reader.read_exact(&mut packed[4..])?;
    let mut checksum = [0; 4];
    reader.read_exact(&mut checksum)?;
    if crc32fast::hash(&packed) != u32::from_be_bytes(checksum) {
        return Err(invalid("committed journal checksum mismatch"));
    }
    let offset = 4 + length;
    let origin = seq(u64::from_be_bytes(packed[offset..].try_into().unwrap()))?;
    let entry = wire::decode(&packed[..offset])?.ok_or_else(|| invalid("empty frame"))?;
    Ok((entry, origin, (packed.len() + 4) as u64))
}

fn validate(entry: &Entry, expected: Seq) -> io::Result<()> {
    let stamp = stamp(entry);
    if stamp.format_version != RECORD_FORMAT_VERSION || stamp.seq != expected {
        return Err(invalid(
            "unsupported record version or noncontiguous sequence",
        ));
    }
    Ok(())
}

fn stamp(entry: &Entry) -> &Stamp {
    match entry {
        Entry::Bytes { stamp, .. }
        | Entry::WriteOutcome { stamp, .. }
        | Entry::Note { stamp, .. }
        | Entry::ConnectionOpened { stamp, .. }
        | Entry::ConnectionClosed { stamp, .. }
        | Entry::ConnectionBroken { stamp, .. }
        | Entry::Exit { stamp, .. } => stamp,
    }
}

fn segment_starts(directory: &Path) -> io::Result<Vec<Seq>> {
    let mut starts = Vec::new();
    for file in fs::read_dir(directory)? {
        let name = file?.file_name();
        let Some(stem) = name.to_str().and_then(|name| name.strip_suffix(".log")) else {
            continue;
        };
        let start = seq(stem.parse().map_err(|_| invalid("invalid segment name"))?)?;
        if name != segment_name(start).as_str() {
            return Err(invalid("noncanonical segment name"));
        }
        starts.push(start);
    }
    starts.sort_unstable();
    Ok(starts)
}

fn committed_starts(state: Checkpoint, mut starts: Vec<Seq>) -> io::Result<Vec<Seq>> {
    let Some(cut) = state.cut else {
        return Ok(Vec::new());
    };
    starts.retain(|start| *start >= state.retained && *start <= cut.segment);
    if starts.first() != Some(&state.retained) || starts.last() != Some(&cut.segment) {
        return Err(invalid("checkpoint refers to missing committed segment"));
    }
    Ok(starts)
}

fn segment_name(start: Seq) -> String {
    format!("{:016}.log", u64::from(start))
}
fn seq(value: u64) -> io::Result<Counter> {
    Counter::try_from(value).map_err(invalid)
}
fn advance(value: Seq) -> io::Result<Seq> {
    seq(u64::from(value) + 1)
}

fn parent_directory(directory: &Path) -> &Path {
    directory
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

fn open_writer_lock(directory: &Path) -> io::Result<File> {
    let path = directory.join(WRITER_LOCK_FILE);
    let open_existing = || OpenOptions::new().read(true).write(true).open(&path);
    match open_existing() {
        Ok(file) => return Ok(file),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    if directory.join(CHECKPOINT_FILE).try_exists()? {
        // A concurrent initializer may have created the lock and the slot
        // after our first open. An actually missing lock is corruption.
        return open_existing();
    }
    match os::private_file(OpenOptions::new().read(true).write(true).create_new(true)).open(&path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => open_existing(),
        result => result,
    }
}

fn sync_file(file: &File) -> io::Result<()> {
    os::sync_file(file)
}
fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}
fn reclaimed(first_seq: Seq) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, Reclaimed { first_seq })
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Fault {
    DataSync,
    SlotWrite,
    SlotSync,
    RotateSync,
    Unlink,
}

#[cfg(not(test))]
fn fault(_: Fault) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
use tests::fault;

#[cfg(test)]
mod tests;
