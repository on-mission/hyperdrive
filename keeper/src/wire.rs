//! Frame: big-endian u32 body size, big-endian u32 JSON header size, UTF-8
//! JSON header, then the raw payload. Body size includes the header-size word.
//! Byte-bearing variants carry a null `bytes` placeholder in the header.
//! Other variants must have an empty payload.
use std::io::{self, Read, Write};

use serde::{de::DeserializeOwned, Serialize};

use crate::protocol::{
    Entry, Reply, Request, SpawnInput, SpawnResult, WatchItem, MAX_FRAME_BYTES,
    MAX_HEADER_BYTES as MAX_WIRE_HEADER_BYTES, MAX_MESSAGE_BYTES, MAX_SPAWN_HEADER_BYTES,
};

/// The JSON component of a byte-bearing value contains a null placeholder. These
/// serializers prevent a caller from accidentally putting bytes in JSON.
pub(crate) mod raw {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        if !bytes.is_empty() {
            return Err(serde::ser::Error::custom(
                "raw bytes belong after the JSON header",
            ));
        }
        serializer.serialize_unit()
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        <()>::deserialize(deserializer)?;
        Ok(Vec::new())
    }
}

/// Implementations move raw bytes between the logical value and its frame.
pub trait Message: Serialize + DeserializeOwned {
    const MAX_HEADER_BYTES: usize = MAX_WIRE_HEADER_BYTES;

    #[doc(hidden)]
    fn payload_mut(&mut self) -> Option<&mut Vec<u8>>;
}

impl Message for SpawnInput {
    const MAX_HEADER_BYTES: usize = MAX_SPAWN_HEADER_BYTES;

    fn payload_mut(&mut self) -> Option<&mut Vec<u8>> {
        None
    }
}

impl Message for SpawnResult {
    fn payload_mut(&mut self) -> Option<&mut Vec<u8>> {
        None
    }
}

// Pass the binding as a macro argument so the pattern and its use share hygiene.
macro_rules! message {
    ($ty:ty, $bytes:ident, $($pattern:pat_param)|+) => {
        impl Message for $ty {
            fn payload_mut(&mut self) -> Option<&mut Vec<u8>> {
                match self {
                    $($pattern)|+ => Some($bytes),
                    _ => None,
                }
            }

        }
    }
}
message!(
    Request,
    bytes,
    Request::Write { bytes, .. } | Request::Note { bytes, .. }
);
message!(
    Entry,
    bytes,
    Entry::Bytes { bytes, .. } | Entry::Note { bytes, .. }
);
message!(
    Reply,
    bytes,
    Reply::Watch {
        item: WatchItem::Entry {
            entry: Entry::Bytes { bytes, .. } | Entry::Note { bytes, .. }
        }
    }
);

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn size(bytes: &[u8]) -> usize {
    u32::from_be_bytes(bytes.try_into().expect("four-byte length")) as usize
}

/// Encode one frame. Moves bytes out briefly so the JSON header stays small.
pub fn encode<W: Write, M: Message>(mut writer: W, message: &mut M) -> io::Result<()> {
    let raw = message
        .payload_mut()
        .map(std::mem::take)
        .unwrap_or_default();
    let result = write_frame_with_limit(&mut writer, message, &raw, M::MAX_HEADER_BYTES);
    if let Some(slot) = message.payload_mut() {
        *slot = raw;
    }
    result
}

#[cfg(test)]
fn write_frame(writer: &mut impl Write, header: &impl Serialize, raw: &[u8]) -> io::Result<()> {
    write_frame_with_limit(writer, header, raw, MAX_WIRE_HEADER_BYTES)
}

fn write_frame_with_limit(
    writer: &mut impl Write,
    header: &impl Serialize,
    raw: &[u8],
    max_header_bytes: usize,
) -> io::Result<()> {
    if raw.len() > MAX_MESSAGE_BYTES {
        return Err(invalid("frame payload exceeds maximum message size"));
    }
    let json = serde_json::to_vec(header)?;
    if json.len() > max_header_bytes {
        return Err(invalid("frame header exceeds maximum header size"));
    }
    let body = 4 + json.len() + raw.len();
    writer.write_all(&(body as u32).to_be_bytes())?;
    writer.write_all(&(json.len() as u32).to_be_bytes())?;
    writer.write_all(&json)?;
    writer.write_all(raw)
}

/// Decode one frame. Clean EOF between frames returns None. A short frame
/// returns UnexpectedEof, which the record uses to recognize torn appends.
pub fn decode<R: Read, M: Message>(mut reader: R) -> io::Result<Option<M>> {
    let mut length = [0; 4];
    if !read_prefix(&mut reader, &mut length)? {
        return Ok(None);
    }
    let frame_len = size(&length);
    if !(5..=MAX_FRAME_BYTES).contains(&frame_len) {
        return Err(invalid("invalid frame size"));
    }
    reader.read_exact(&mut length)?;
    let header_len = size(&length);
    if header_len == 0 || header_len > M::MAX_HEADER_BYTES || header_len > frame_len - 4 {
        return Err(invalid("invalid frame header size"));
    }
    let payload_len = frame_len - 4 - header_len;
    if payload_len > MAX_MESSAGE_BYTES {
        return Err(invalid("frame payload exceeds maximum message size"));
    }
    let mut header = vec![0; header_len];
    reader.read_exact(&mut header)?;
    let mut value: M = serde_json::from_slice(&header)?;
    match value.payload_mut() {
        Some(payload) => {
            payload.resize(payload_len, 0);
            reader.read_exact(payload)?;
        }
        None if payload_len != 0 => return Err(invalid("unexpected raw payload")),
        None => {}
    }
    Ok(Some(value))
}

pub(crate) fn read_prefix(reader: &mut impl Read, prefix: &mut [u8; 4]) -> io::Result<bool> {
    loop {
        match reader.read(&mut prefix[..1]) {
            Ok(0) => return Ok(false),
            Ok(_) => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    reader.read_exact(&mut prefix[1..])?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{ChannelSpec, Counter, LaunchSpec, Refusal, SPAWN_FORMAT_VERSION};

    #[test]
    fn accepts_a_full_64_mib_payload() {
        let mut request = Request::Write {
            epoch: Counter::try_from(1).unwrap(),
            connection: "stdio#0".into(),
            op_id: "large".into(),
            bytes: vec![42; MAX_MESSAGE_BYTES],
        };
        let mut frame = Vec::new();
        encode(&mut frame, &mut request).unwrap();
        assert_eq!(
            decode::<_, Request>(frame.as_slice()).unwrap(),
            Some(request)
        );
    }

    #[test]
    fn writes_raw_bytes_after_json_and_decodes_consecutive_frames() {
        let mut request = Request::Write {
            epoch: Counter::try_from(1).unwrap(),
            connection: "stdio#0".into(),
            op_id: "send/abc/initialize".into(),
            bytes: vec![0, 255, 10, 128],
        };
        let mut stream = Vec::new();
        encode(&mut stream, &mut request).unwrap();
        let header_len = size(&stream[4..8]);
        let header: serde_json::Value = serde_json::from_slice(&stream[8..8 + header_len]).unwrap();
        assert_eq!(header["opId"], "send/abc/initialize");
        assert_eq!(header["bytes"], serde_json::Value::Null);
        assert_eq!(&stream[8 + header_len..], &[0, 255, 10, 128]);

        encode(&mut stream, &mut Request::Identify).unwrap();
        let mut input = stream.as_slice();
        assert_eq!(decode::<_, Request>(&mut input).unwrap(), Some(request));
        assert_eq!(
            decode::<_, Request>(&mut input).unwrap(),
            Some(Request::Identify)
        );
        assert_eq!(decode::<_, Request>(&mut input).unwrap(), None);
    }

    #[test]
    fn distinguishes_truncation_and_rejects_oversize_lengths() {
        let mut reply = Reply::Refused {
            refusal: Refusal::LeaseRequired,
        };
        let mut frame = Vec::new();
        encode(&mut frame, &mut reply).unwrap();
        for available in 1..frame.len() {
            assert_eq!(
                decode::<_, Reply>(&frame[..available]).unwrap_err().kind(),
                io::ErrorKind::UnexpectedEof
            );
        }
        assert_eq!(decode::<_, Reply>(frame.as_slice()).unwrap(), Some(reply));
        let oversize = ((MAX_FRAME_BYTES + 1) as u32).to_be_bytes();
        assert_eq!(
            decode::<_, Reply>(&oversize[..]).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn rejects_oversize_outbound_without_consuming_its_bytes() {
        let mut note = Request::Note {
            epoch: Counter::default(),
            op_id: "note/i/timer/1".into(),
            bytes: vec![0; MAX_MESSAGE_BYTES + 1],
        };
        let mut frame = Vec::new();
        assert!(encode(&mut frame, &mut note).is_err());
        assert!(frame.is_empty());
        assert_eq!(note.payload_mut().unwrap().len(), MAX_MESSAGE_BYTES + 1);
    }

    #[test]
    fn accepts_large_spawn_headers_and_keeps_ordinary_headers_capped() {
        let mut spawn = SpawnInput {
            format_version: SPAWN_FORMAT_VERSION,
            launch: LaunchSpec {
                command: "/agent".into(),
                args: vec![],
                env: [("LARGE".into(), "x".repeat(200_000))].into(),
                cwd: "/".into(),
                channels: vec![ChannelSpec::Stdio { id: "stdio".into() }],
            },
            incarnation: "case".into(),
            session_directory: "/session".into(),
            socket_root: "/socket".into(),
            diagnostic_log: "/diagnostic.log".into(),
            record_cap_bytes: None,
        };
        let mut frame = Vec::new();
        encode(&mut frame, &mut spawn).unwrap();
        assert_eq!(
            decode::<_, SpawnInput>(frame.as_slice()).unwrap(),
            Some(spawn)
        );

        let mut note = Request::Note {
            epoch: Counter::default(),
            op_id: "x".repeat(MAX_WIRE_HEADER_BYTES),
            bytes: vec![],
        };
        frame.clear();
        assert!(encode(&mut frame, &mut note).is_err());
        assert!(frame.is_empty());

        let header = serde_json::to_vec(&serde_json::json!({
            "type": "note",
            "epoch": 0,
            "opId": "x".repeat(MAX_WIRE_HEADER_BYTES),
            "bytes": null,
        }))
        .unwrap();
        frame.extend_from_slice(&((4 + header.len()) as u32).to_be_bytes());
        frame.extend_from_slice(&(header.len() as u32).to_be_bytes());
        frame.extend_from_slice(&header);
        assert!(decode::<_, Request>(frame.as_slice()).is_err());
    }

    #[test]
    fn rejects_inline_bytes_and_payload_on_metadata_only_frames() {
        let mut frame = Vec::new();
        write_frame(
            &mut frame,
            &serde_json::json!({
                "type": "note", "epoch": 1, "opId": "n", "bytes": [1]
            }),
            &[],
        )
        .unwrap();
        assert!(decode::<_, Request>(frame.as_slice()).is_err());
        frame.clear();
        write_frame(&mut frame, &Request::Identify, &[1]).unwrap();
        assert!(decode::<_, Request>(frame.as_slice()).is_err());
        assert!(serde_json::from_str::<Counter>("9007199254740992").is_err());
    }
}
