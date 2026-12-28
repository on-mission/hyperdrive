use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::Path,
};

use super::{fault, invalid, seq, sync_file, Fault, Seq};
use crate::{
    os,
    protocol::{Counter, CHECKPOINT_FILE},
};

const SLOT: usize = 4096;
const MAGIC: &[u8; 8] = b"HKCUT\0\0\x01";
const RESERVE: &str = "checkpoint.reserve";
const RESERVE_BLOCKS: usize = 64;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Cut {
    pub segment: Seq,
    pub offset: u64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(super) struct Checkpoint {
    pub generation: u64,
    pub first: Seq,
    pub op_floor: Seq,
    pub epoch: Counter,
    pub next: Seq,
    /// First segment physically retained, including any receipt-only history.
    pub retained: Seq,
    pub cut: Option<Cut>,
}

impl Checkpoint {
    fn encode(self) -> [u8; SLOT] {
        let fields = [
            self.generation,
            self.first.into(),
            self.op_floor.into(),
            self.epoch.into(),
            self.next.into(),
            self.retained.into(),
            self.cut.map_or(u64::MAX, |cut| cut.segment.into()),
            self.cut.map_or(0, |cut| cut.offset),
        ];
        let mut bytes = [0; SLOT];
        bytes[..8].copy_from_slice(MAGIC);
        for (word, field) in bytes[8..].as_chunks_mut::<8>().0.iter_mut().zip(fields) {
            word.copy_from_slice(&field.to_be_bytes());
        }
        let checksum = crc32fast::hash(&bytes[..SLOT - 4]);
        bytes[SLOT - 4..].copy_from_slice(&checksum.to_be_bytes());
        bytes
    }

    /// Invalid checksum means a torn slot; malformed committed fields are an
    /// error rather than permission to fall back past a completed ack.
    fn decode(bytes: &[u8; SLOT], slot: usize) -> io::Result<Option<Self>> {
        if crc32fast::hash(&bytes[..SLOT - 4]).to_be_bytes() != bytes[SLOT - 4..] {
            return Ok(None);
        }
        if &bytes[..8] != MAGIC {
            return Err(invalid("unknown checkpoint format"));
        }
        let word = |index: usize| {
            let offset = 8 + 8 * index;
            u64::from_be_bytes(bytes[offset..offset + 8].try_into().unwrap())
        };
        let generation = word(0);
        if generation % 2 != slot as u64 {
            return Err(invalid("checkpoint generation does not match slot"));
        }
        let cut = (word(6) != u64::MAX)
            .then(|| {
                Ok::<_, io::Error>(Cut {
                    segment: seq(word(6))?,
                    offset: word(7),
                })
            })
            .transpose()?;
        let state = Self {
            generation,
            first: seq(word(1))?,
            op_floor: seq(word(2))?,
            epoch: seq(word(3))?,
            next: seq(word(4))?,
            retained: seq(word(5))?,
            cut,
        };
        if state.op_floor > state.first
            || state.first > state.next
            || state.retained > state.op_floor
            || match cut {
                Some(cut) => {
                    cut.offset == 0 || cut.segment < state.retained || cut.segment >= state.next
                }
                None => state.first != state.next || state.retained != state.next || word(7) != 0,
            }
        {
            return Err(invalid("inconsistent checkpoint boundaries"));
        }
        Ok(Some(state))
    }
}

pub(super) fn read(file: &File) -> io::Result<Checkpoint> {
    let mut newest: Option<Checkpoint> = None;
    for slot in 0..2 {
        let mut bytes = [0; SLOT];
        match os::read_exact_at(file, &mut bytes, (slot * SLOT) as u64) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => continue,
            Err(error) => return Err(error),
        }
        if let Some(state) = Checkpoint::decode(&bytes, slot)? {
            if newest.is_none_or(|current| state.generation > current.generation) {
                newest = Some(state);
            }
        }
    }
    newest.ok_or_else(|| invalid("no valid checkpoint slot"))
}

/// Create the reserve with real writes rather than a sparse set_len. The
/// reserve is consumed only to unblock metadata on a full filesystem.
pub(super) fn reserve(directory: &Path) -> io::Result<()> {
    let path = directory.join(RESERVE);
    let mut file =
        match os::private_file(OpenOptions::new().write(true).create_new(true)).open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
            Err(error) => return Err(error),
        };
    // Distinct blocks also avoid a zero-filled extent being optimized away.
    let result = (|| {
        for block in 0..RESERVE_BLOCKS {
            let mut bytes = [0x5a; SLOT];
            bytes[..8].copy_from_slice(&(block as u64).to_be_bytes());
            file.write_all(&bytes)?;
        }
        sync_file(&file)?;
        os::sync_dir(directory)
    })();
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}

pub(super) fn open(directory: &Path, fresh: bool) -> io::Result<File> {
    let path = directory.join(CHECKPOINT_FILE);
    match OpenOptions::new().read(true).write(true).open(&path) {
        Ok(file) => Ok(file),
        Err(error) if error.kind() == io::ErrorKind::NotFound && fresh => {
            reserve(directory)?;
            let mut file =
                os::private_file(OpenOptions::new().read(true).write(true).create_new(true))
                    .open(&path)?;
            let result = (|| {
                file.write_all(&Checkpoint::default().encode())?;
                // Write the inactive slot as allocated, invalid data.
                file.write_all(&[0xa5; SLOT])?;
                sync_file(&file)?;
                os::sync_dir(directory)?;
                Ok(file)
            })();
            if result.is_err() {
                let _ = fs::remove_file(path);
            }
            result
        }
        Err(error) => Err(error),
    }
}

/// Commit through the inactive slot. On ENOSPC during ack, release the
/// emergency extent and retry the identical update. No history is deleted
/// until this succeeds. A caller must not discard data on an ambiguous error.
pub(super) fn publish(
    file: &File,
    directory: &Path,
    current: Checkpoint,
    mut next: Checkpoint,
    reclaim: bool,
) -> io::Result<Checkpoint> {
    next.generation = current
        .generation
        .checked_add(1)
        .ok_or_else(|| invalid("checkpoint generation exhausted"))?;
    let bytes = next.encode();
    let offset = (next.generation % 2) * SLOT as u64;
    let write = || {
        fault(Fault::SlotWrite)?;
        os::write_all_at(file, &bytes, offset)?;
        fault(Fault::SlotSync)?;
        sync_file(file)
    };
    match write() {
        Err(error) if reclaim && os::is_disk_full(&error) => {
            match fs::remove_file(directory.join(RESERVE)) {
                Ok(()) => {
                    os::sync_dir(directory)?;
                    write()?;
                }
                Err(missing) if missing.kind() == io::ErrorKind::NotFound => return Err(error),
                Err(error) => return Err(error),
            }
        }
        result => result?,
    }
    Ok(next)
}
