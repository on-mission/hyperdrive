use super::*;
use crate::protocol::MAX_MESSAGE_BYTES;
#[cfg(unix)]
use crate::protocol::PROTOCOL_VERSION;
use std::{
    cell::RefCell,
    collections::VecDeque,
    sync::atomic::{AtomicUsize, Ordering},
};

thread_local! {
    static FAULTS: RefCell<VecDeque<(Fault, i32)>> = const { RefCell::new(VecDeque::new()) };
}

#[cfg(unix)]
fn fail(points: &[(Fault, i32)]) {
    FAULTS.with(|faults| {
        let mut faults = faults.borrow_mut();
        assert!(faults.is_empty());
        faults.extend(points);
    });
}

pub(super) fn fault(point: Fault) -> io::Result<()> {
    FAULTS.with(|faults| {
        let mut faults = faults.borrow_mut();
        if faults.front().is_some_and(|(next, _)| *next == point) {
            return Err(io::Error::from_raw_os_error(faults.pop_front().unwrap().1));
        }
        Ok(())
    })
}

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        loop {
            let path = std::env::temp_dir().join(format!(
                "hyper-keeper-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match os::private_dir(&mut fs::DirBuilder::new()).create(&path) {
                Ok(()) => return Self(path),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("create scratch: {error}"),
            }
        }
    }
    fn open(&self) -> Record {
        Record::open(&self.0).unwrap()
    }
    fn path(&self, start: u64) -> PathBuf {
        self.0.join(segment_name(n(start)))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn n(value: u64) -> Seq {
    seq(value).unwrap()
}
fn stamp_at(seq: u64) -> Stamp {
    Stamp {
        seq: n(seq),
        format_version: RECORD_FORMAT_VERSION,
        wall_ms: n(1_700_000_000_000 + seq),
        mono_ms: n(42 + seq),
    }
}
fn incoming(seq: u64, bytes: Vec<u8>) -> Entry {
    Entry::Bytes {
        stamp: stamp_at(seq),
        connection: "stdio#0".into(),
        dir: Direction::In,
        op_id: None,
        bytes,
    }
}
fn outgoing(seq: u64, id: &str, connection: &str, bytes: Vec<u8>) -> Entry {
    Entry::Bytes {
        stamp: stamp_at(seq),
        connection: connection.into(),
        dir: Direction::Out,
        op_id: Some(id.into()),
        bytes,
    }
}
fn completion(seq: u64, id: &str, attempt: u64, outcome: WriteOutcome) -> Entry {
    Entry::WriteOutcome {
        stamp: stamp_at(seq),
        op_id: id.into(),
        attempt_seq: n(attempt),
        outcome,
    }
}
fn read(reader: &RecordReader, from: u64) -> io::Result<Vec<Entry>> {
    let mut entries = Vec::new();
    reader.replay(n(from), |entry| {
        entries.push(entry);
        Ok(())
    })?;
    Ok(entries)
}
fn sequences(reader: &RecordReader, from: u64) -> Vec<u64> {
    let mut result = Vec::new();
    reader
        .replay(n(from), |entry| {
            result.push(stamp(&entry).seq.into());
            Ok(())
        })
        .unwrap();
    result
}
fn accept(record: &mut Record, seq: u64, id: &str, bytes: Vec<u8>) -> Admission {
    record
        .admit_write(&mut outgoing(seq, id, "stdio#0", bytes))
        .unwrap()
        .unwrap()
}

#[test]
fn publication_and_offline_reader_use_only_the_synced_cut() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    let mut entry = incoming(0, vec![0, 255, 128]);
    record.append(&mut entry).unwrap();
    assert!(read(&record.reader(), 0).unwrap().is_empty());
    assert_eq!(record.durable_seq(), None);
    assert_eq!(record.sync().unwrap(), Some(n(0)));
    assert_eq!(read(&record.reader(), 0).unwrap(), [entry.clone()]);
    record.append(&mut incoming(1, vec![5])).unwrap();
    drop(record);
    let snapshot = RecordReader::open(&scratch.0).unwrap();
    let untrimmed_size = fs::metadata(scratch.path(0)).unwrap().len();
    assert_eq!(read(&snapshot, 0).unwrap(), [entry.clone()]);
    assert_eq!(fs::metadata(scratch.path(0)).unwrap().len(), untrimmed_size);
    let recovered = scratch.open();
    assert_eq!(recovered.next_seq(), n(1));
    assert_eq!(read(&recovered.reader(), 0).unwrap(), [entry]);
    assert!(fs::metadata(scratch.path(0)).unwrap().len() < untrimmed_size);
}

#[test]
fn reopen_discards_complete_frames_zeros_garbage_and_future_segments() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![1])).unwrap();
    record.sync().unwrap();
    let cut = fs::metadata(scratch.path(0)).unwrap().len();
    drop(record);

    let mut tail = OpenOptions::new()
        .append(true)
        .open(scratch.path(0))
        .unwrap();
    tail.write_all(
        &encode_record(&mut outgoing(1, "never-admitted", "stdio#0", vec![2]), n(1)).unwrap(),
    )
    .unwrap();
    tail.write_all(&[0; 4096]).unwrap();
    tail.write_all(b"untrusted garbage").unwrap();
    drop(tail);
    fs::write(scratch.path(2), [255; 30]).unwrap();
    let mut record = scratch.open();
    assert_eq!(fs::metadata(scratch.path(0)).unwrap().len(), cut);
    assert!(!scratch.path(2).exists());
    assert_eq!(sequences(&record.reader(), 0), [0]);
    assert!(matches!(
        accept(&mut record, 1, "never-admitted", vec![2]),
        Admission::Accepted(_)
    ));
}

#[test]
fn committed_corruption_is_an_error_even_when_an_older_slot_exists() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![0])).unwrap();
    record.sync().unwrap();
    record.append(&mut incoming(1, vec![1])).unwrap();
    record.sync().unwrap();
    drop(record);
    let mut file = OpenOptions::new()
        .write(true)
        .open(scratch.path(0))
        .unwrap();
    file.seek(SeekFrom::End(-1)).unwrap();
    let crc = encode_record(&mut incoming(1, vec![1]), n(1))
        .unwrap()
        .pop()
        .unwrap();
    file.write_all(&[crc ^ 1]).unwrap();
    assert!(Record::open(&scratch.0).is_err());
    assert!(read(&RecordReader::open(&scratch.0).unwrap(), 0).is_err());
}

#[test]
fn writer_is_exclusive_and_offline_reader_does_not_open_under_it() {
    let scratch = Scratch::new();
    let writer = scratch.open();
    let Err(error) = Record::open(&scratch.0) else {
        panic!("second writer admitted")
    };
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    let Err(error) = RecordReader::open(&scratch.0) else {
        panic!("offline reader admitted")
    };
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    drop(writer);
    assert!(RecordReader::open(&scratch.0).is_ok());
    assert!(Record::open(&scratch.0).is_ok());
}

#[cfg(unix)]
#[test]
fn failed_admission_data_sync_records_not_written_without_dispatch() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![7])).unwrap();
    fail(&[(Fault::DataSync, libc::EIO)]);
    assert_eq!(
        accept(&mut record, 1, "a", vec![2]),
        Admission::Existing(receipt(
            "a".into(),
            n(1),
            ReceiptState::Done {
                outcome: WriteOutcome::NotWritten
            }
        )),
    );
    let mut not_written = completion(2, "a", 1, WriteOutcome::NotWritten);
    if let Entry::WriteOutcome { stamp, .. } = &mut not_written {
        // The journal has the admission's clock sample, not a vendor sample.
        *stamp = Stamp {
            seq: n(2),
            ..stamp_at(1)
        };
    }
    assert_eq!(
        read(&record.reader(), 0).unwrap(),
        [
            incoming(0, vec![7]),
            outgoing(1, "a", "stdio#0", vec![2]),
            not_written,
        ]
    );
    drop(record);
    let mut recovered = scratch.open();
    assert!(matches!(
        accept(&mut recovered, 3, "a", vec![2]),
        Admission::Accepted(_)
    ));
}

#[cfg(unix)]
#[test]
fn repeated_data_sync_failure_leaves_attempt_unadmitted_and_inbound_retryable() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![10])).unwrap();
    fail(&[
        (Fault::DataSync, libc::ENOSPC),
        (Fault::DataSync, libc::ENOSPC),
    ]);
    assert_eq!(
        record
            .admit_write(&mut outgoing(1, "a", "stdio#0", vec![2]))
            .unwrap_err()
            .raw_os_error(),
        Some(libc::ENOSPC),
    );
    assert_eq!(record.next_seq(), n(1));
    assert!(sequences(&record.reader(), 0).is_empty());
    record.sync().unwrap();
    assert_eq!(sequences(&record.reader(), 0), [0]);
    assert!(matches!(
        accept(&mut record, 1, "a", vec![2]),
        Admission::Accepted(_)
    ));
}

#[cfg(unix)]
#[test]
fn failed_checkpoint_write_does_not_dispatch_and_reopen_ignores_the_tail() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    fail(&[(Fault::SlotWrite, libc::ENOSPC)]);
    assert!(record
        .admit_write(&mut outgoing(0, "a", "stdio#0", vec![1]))
        .is_err());
    assert!(sequences(&record.reader(), 0).is_empty());
    drop(record);
    let mut recovered = scratch.open();
    assert_eq!(recovered.next_seq(), n(0));
    assert!(matches!(
        accept(&mut recovered, 0, "a", vec![1]),
        Admission::Accepted(_)
    ));
}

#[cfg(unix)]
#[test]
fn ambiguous_checkpoint_sync_and_missing_outcome_stay_unknown_after_reopen() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    fail(&[(Fault::SlotSync, libc::EIO)]);
    assert!(record
        .admit_write(&mut outgoing(0, "a", "stdio#0", vec![1]))
        .is_err());
    assert!(record.sync().is_err());
    drop(record);
    // The whole slot survived in cache. It is safe to honor the cut because
    // the journal data synced before the slot write, but we cannot retry.
    let mut recovered = scratch.open();
    assert_eq!(
        accept(&mut recovered, 1, "a", vec![1]),
        Admission::Unknown { seq: n(0) }
    );
}

#[cfg(unix)]
#[test]
fn failed_outcome_sync_cannot_manufacture_not_written() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    assert!(matches!(
        accept(&mut record, 0, "a", vec![1]),
        Admission::Accepted(_)
    ));
    fail(&[(Fault::DataSync, libc::EIO)]);
    assert!(record
        .finish_write(&mut completion(1, "a", 0, WriteOutcome::Written))
        .is_err());
    drop(record);
    let mut recovered = scratch.open();
    assert_eq!(
        accept(&mut recovered, 1, "a", vec![1]),
        Admission::Unknown { seq: n(0) }
    );
}

#[cfg(unix)]
#[test]
fn ack_uses_reserved_space_before_unlink_and_preserves_next_sequence() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![1])).unwrap();
    record.sync().unwrap();
    assert!(scratch.0.join("checkpoint.reserve").exists());
    fail(&[(Fault::SlotWrite, libc::ENOSPC)]);
    assert_eq!(record.ack(n(0), n(1)).unwrap(), Ok(()));
    assert!(!scratch.path(0).exists());
    assert_eq!(record.durable_seq(), Some(n(0)));
    drop(record);
    let mut recovered = scratch.open();
    assert_eq!(recovered.first_seq(), n(1));
    recovered.append(&mut incoming(1, vec![42])).unwrap();
    recovered.sync().unwrap();
    assert_eq!(sequences(&recovered.reader(), 1), [1]);
}

#[cfg(unix)]
#[test]
fn exhausted_ack_reserve_keeps_history_and_does_not_poison_appends() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![1])).unwrap();
    record.sync().unwrap();
    fail(&[
        (Fault::SlotSync, libc::ENOSPC),
        (Fault::SlotSync, libc::ENOSPC),
    ]);
    assert_eq!(
        record.ack(n(0), n(1)).unwrap_err().raw_os_error(),
        Some(libc::ENOSPC)
    );
    assert!(scratch.path(0).exists());
    assert_eq!(record.first_seq(), n(0));
    record.append(&mut incoming(1, vec![2])).unwrap();
    record.sync().unwrap();
    drop(record);
    assert_eq!(sequences(&scratch.open().reader(), 0), [0, 1]);
}

#[cfg(unix)]
#[test]
fn committed_ack_survives_failed_unlink_and_allows_progress() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![1])).unwrap();
    record.sync().unwrap();
    fail(&[(Fault::Unlink, libc::EIO)]);
    assert!(record.ack(n(0), n(1)).is_err());
    assert_eq!(record.first_seq(), n(1));
    assert!(scratch.path(0).exists());
    record.append(&mut incoming(1, vec![2])).unwrap();
    record.sync().unwrap();
    drop(record);
    let recovered = scratch.open();
    assert!(!scratch.path(0).exists());
    assert_eq!(sequences(&recovered.reader(), 1), [1]);
}

#[test]
fn first_admission_pins_payload_across_replay_ack_and_retry() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    assert!(matches!(
        accept(&mut record, 0, "a", vec![42]),
        Admission::Accepted(_)
    ));
    record
        .finish_write(&mut completion(1, "a", 0, WriteOutcome::NotWritten))
        .unwrap();
    assert!(matches!(
        accept(&mut record, 2, "a", vec![42]),
        Admission::Accepted(_)
    ));
    assert_eq!(
        record.ack(n(2), n(1)).unwrap(),
        Err(Refusal::InvalidOpIdFloor {
            minimum: n(0),
            maximum: n(0)
        })
    );
    assert_eq!(record.ack(n(2), n(0)).unwrap(), Ok(()));
    assert!(read(&record.reader(), 0).is_err());
    record
        .finish_write(&mut completion(3, "a", 2, WriteOutcome::Written))
        .unwrap();
    drop(record);

    let mut recovered = scratch.open();
    assert_eq!(
        accept(&mut recovered, 4, "a", vec![42]),
        Admission::Existing(receipt(
            "a".into(),
            n(2),
            ReceiptState::Done {
                outcome: WriteOutcome::Written
            }
        ))
    );
    for (connection, bytes) in [("stdio#0", vec![43]), ("tools#1", vec![42])] {
        assert_eq!(
            recovered
                .admit_write(&mut outgoing(4, "a", connection, bytes))
                .unwrap(),
            Err(Refusal::OpIdConflict)
        );
    }
    assert_eq!(
        recovered
            .admit_note(&mut Entry::Note {
                stamp: stamp_at(4),
                op_id: "a".into(),
                bytes: vec![42]
            })
            .unwrap(),
        Err(Refusal::OpIdConflict)
    );

    // Old retry and outcome remain replayable, but must not resurrect a retired op id on reopen.
    assert_eq!(recovered.ack(n(2), n(1)).unwrap(), Ok(()));
    drop(recovered);
    let recovered = scratch.open();
    assert!(!recovered.ops.contains_key("a"));
    assert_eq!(sequences(&recovered.reader(), 3), [3]);
}

#[cfg(unix)]
#[test]
fn persisted_epoch_survives_reopen_and_failed_persistence_never_grants() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    let mut leases = crate::lease::Leases::new(record.max_epoch_seen());
    fail(&[(Fault::SlotWrite, libc::EIO)]);
    let persist = |record: &mut Record, epoch| {
        record
            .persist_epoch(epoch)
            .and_then(|result| result.map_err(|_| invalid("unexpected epoch rejection")))
    };
    assert!(leases
        .acquire(1, true, PROTOCOL_VERSION, n(5), |epoch| persist(
            &mut record,
            epoch
        ))
        .is_err());
    assert_eq!(record.max_epoch_seen(), n(0));
    assert_eq!(
        leases
            .acquire(1, true, PROTOCOL_VERSION, n(5), |epoch| persist(
                &mut record,
                epoch
            ))
            .unwrap(),
        Ok(())
    );
    drop(record);
    let mut record = scratch.open();
    for value in [4, 5] {
        assert_eq!(
            record.persist_epoch(n(value)).unwrap(),
            Err(Refusal::StaleEpoch {
                max_epoch_seen: n(5)
            })
        );
    }
    assert_eq!(record.persist_epoch(n(6)).unwrap(), Ok(()));
}

#[test]
fn sixty_four_mib_frame_rotates_and_reader_reports_mid_replay_reclaim() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![1])).unwrap();
    let large = incoming(1, vec![0x54; MAX_MESSAGE_BYTES]);
    record.append(&mut large.clone()).unwrap();
    record.append(&mut incoming(2, vec![2])).unwrap();
    record.sync().unwrap();
    assert!(scratch.path(0).exists() && scratch.path(1).exists() && scratch.path(2).exists());
    drop(record);
    let mut recovered = scratch.open();
    let reader = recovered.reader();
    let mut visited = Vec::new();
    reader
        .replay(n(1), |entry| {
            if stamp(&entry).seq == n(1) {
                assert_eq!(entry, large);
            }
            visited.push(stamp(&entry).seq);
            Ok(())
        })
        .unwrap();
    assert_eq!(visited, [n(1), n(2)]);
    let error = reader
        .replay(n(0), |_| {
            assert_eq!(recovered.ack(n(2), n(3)).unwrap(), Ok(()));
            Ok(())
        })
        .unwrap_err();
    assert_eq!(
        error
            .get_ref()
            .unwrap()
            .downcast_ref::<Reclaimed>()
            .unwrap()
            .first_seq,
        n(3)
    );
}

#[cfg(unix)]
#[test]
fn failed_segment_creation_sync_keeps_published_prefix() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record
        .append(&mut incoming(0, vec![1; SEGMENT_BYTES as usize]))
        .unwrap();
    record.sync().unwrap();
    fail(&[(Fault::RotateSync, libc::EIO)]);
    assert!(record.append(&mut incoming(1, vec![2])).is_err());
    assert_eq!(sequences(&record.reader(), 0), [0]);
    record.append(&mut incoming(1, vec![2])).unwrap();
    record.sync().unwrap();
    assert_eq!(sequences(&record.reader(), 0), [0, 1]);
}

#[test]
fn torn_inactive_slot_leaves_older_cut_authoritative() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![1])).unwrap();
    record.sync().unwrap();
    let state = record.published;
    record.append(&mut incoming(1, vec![2])).unwrap();
    drop(record);
    let file = OpenOptions::new()
        .write(true)
        .open(scratch.0.join(CHECKPOINT_FILE))
        .unwrap();
    os::write_all_at(
        &file,
        b"torn slot write",
        ((state.generation + 1) % 2) * 4096,
    )
    .unwrap();
    let recovered = scratch.open();
    assert_eq!(sequences(&recovered.reader(), 0), [0]);
}

#[test]
fn missing_committed_segment_is_corruption_not_an_empty_journal() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![1])).unwrap();
    record.sync().unwrap();
    drop(record);
    fs::remove_file(scratch.path(0)).unwrap();
    assert!(Record::open(&scratch.0).is_err());
    assert!(RecordReader::open(&scratch.0).is_err());
}

#[cfg(unix)]
#[test]
fn ambiguous_ack_keeps_files_until_recovery_publication() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    record.append(&mut incoming(0, vec![1])).unwrap();
    record.sync().unwrap();
    fail(&[
        (Fault::SlotSync, libc::ENOSPC),
        (Fault::SlotSync, libc::ENOSPC),
    ]);
    assert!(record.ack(n(0), n(1)).is_err());
    assert!(scratch.path(0).exists());
    drop(record);

    // The attempted slot survived. Reopen first syncs it, then reclaims.
    let recovered = scratch.open();
    assert_eq!(recovered.first_seq(), n(1));
    assert!(!scratch.path(0).exists());
    assert_eq!(recovered.next_seq(), n(1));
}

#[test]
fn note_receipt_survives_logical_ack_until_its_independent_floor() {
    let scratch = Scratch::new();
    let note = |index, bytes| Entry::Note {
        stamp: stamp_at(index),
        op_id: "timer".into(),
        bytes,
    };
    let mut record = scratch.open();
    assert_eq!(
        record.admit_note(&mut note(0, vec![1, 0, 2])).unwrap(),
        Ok(n(0))
    );
    assert_eq!(record.ack(n(0), n(0)).unwrap(), Ok(()));
    assert!(scratch.path(0).exists());
    drop(record);
    let mut recovered = scratch.open();
    assert_eq!(
        recovered.admit_note(&mut note(1, vec![1, 0, 2])).unwrap(),
        Ok(n(0))
    );
    assert_eq!(
        recovered.admit_note(&mut note(1, vec![1, 0, 3])).unwrap(),
        Err(Refusal::OpIdConflict)
    );
    assert_eq!(recovered.ack(n(0), n(1)).unwrap(), Ok(()));
    assert!(!scratch.path(0).exists());
}

#[test]
fn losing_checkpoint_after_ack_all_does_not_reset_epoch_or_sequence() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    assert_eq!(record.persist_epoch(n(12)).unwrap(), Ok(()));
    record.append(&mut incoming(0, vec![1])).unwrap();
    record.sync().unwrap();
    assert_eq!(record.ack(n(0), n(1)).unwrap(), Ok(()));
    drop(record);
    fs::remove_file(scratch.0.join(CHECKPOINT_FILE)).unwrap();
    assert!(Record::open(&scratch.0).is_err());
    assert!(!scratch.0.join(CHECKPOINT_FILE).exists());
}

#[test]
fn a_published_admission_without_vendor_outcome_is_unknown_after_keeper_loss() {
    let scratch = Scratch::new();
    let mut keeper = scratch.open();
    assert!(matches!(
        accept(&mut keeper, 0, "a", vec![1]),
        Admission::Accepted(_)
    ));
    // Crash after successful checkpoint publication and before dispatch.
    drop(keeper);
    let mut reopened = scratch.open();
    assert_eq!(
        accept(&mut reopened, 1, "a", vec![1]),
        Admission::Unknown { seq: n(0) }
    );
    assert_eq!(sequences(&reopened.reader(), 0), [0]);
}

#[test]
fn live_cursor_decodes_only_new_entries_as_record_grows() {
    let scratch = Scratch::new();
    let mut record = scratch.open();
    for seq in 0..4096 {
        record.append(&mut incoming(seq, vec![b'x'; 512])).unwrap();
    }
    record.sync().unwrap();
    let mut cursor = ReplayCursor::new(n(0));
    let mut observed = 0;
    loop {
        let batch = record
            .reader()
            .read_batch(&mut cursor, 128, 1024 * 1024)
            .unwrap();
        if batch.is_empty() {
            break;
        }
        assert!(batch.len() <= 128);
        observed += batch.len();
    }
    assert_eq!(observed, 4096);
    assert_eq!(cursor.decoded_entries(), 4096);
    for seq in 4096..4116 {
        record.append(&mut incoming(seq, vec![b'y'; 512])).unwrap();
        record.sync().unwrap();
        let before = cursor.decoded_entries();
        let batch = record
            .reader()
            .read_batch(&mut cursor, 128, 1024 * 1024)
            .unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(
            cursor.decoded_entries() - before,
            1,
            "live read must not rescan the growing segment"
        );
    }
}
