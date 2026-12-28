//! Validation for the private bootstrap. This module does not launch a child.
use crate::{
    os,
    protocol::{ChannelSpec, SpawnInput, SPAWN_FORMAT_VERSION},
};
use std::{collections::HashSet, io, path::Path};

/// Validate before publishing a descriptor or starting the agent. Socket
/// parents must already exist; resolving them prevents symlink escape.
pub fn validate_spawn(input: &SpawnInput) -> io::Result<()> {
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidInput, message);
    if input.format_version != SPAWN_FORMAT_VERSION {
        return Err(invalid("unsupported spawn format"));
    }
    if !Path::new(&input.launch.command).is_absolute() {
        return Err(invalid("command must be absolute"));
    }
    if !Path::new(&input.launch.cwd).is_absolute()
        || !Path::new(&input.session_directory).is_absolute()
        || !Path::new(&input.diagnostic_log).is_absolute()
    {
        return Err(invalid("bootstrap paths must be absolute"));
    }
    let root = os::validate_socket_root(&input.socket_root)?;
    let mut ids = HashSet::new();
    for channel in &input.launch.channels {
        let (id, path) = match channel {
            ChannelSpec::Stdio { id } => (id, None),
            ChannelSpec::UnixListen { id, path } => (id, Some(path)),
        };
        if id.is_empty() || id == "stderr" || id.contains('#') || !ids.insert(id) {
            return Err(invalid("invalid or reserved channel id"));
        }
        if let Some(path) = path {
            os::validate_listen_address(path, &root)?;
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::{
        protocol::{LaunchSpec, MAX_SOCKET_PATH_BYTES},
        wire,
    };
    use std::fs;
    use std::{
        collections::BTreeMap,
        os::unix::fs::symlink,
        sync::atomic::{AtomicU64, Ordering},
    };

    #[test]
    fn bootstrap_validates_private_socket_and_uses_socket_framing() {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "keeper-spawn-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        let outside = std::env::temp_dir();
        symlink(&outside, root.join("escape")).unwrap();
        let mut input = SpawnInput {
            format_version: SPAWN_FORMAT_VERSION,
            launch: LaunchSpec {
                command: "/bin/echo".into(),
                args: vec![],
                env: BTreeMap::new(),
                cwd: root.to_string_lossy().into(),
                channels: vec![
                    ChannelSpec::Stdio { id: "stdio".into() },
                    ChannelSpec::UnixListen {
                        id: "tools".into(),
                        path: root.join("tools.sock").to_string_lossy().into(),
                    },
                ],
            },
            incarnation: "test".into(),
            session_directory: root.to_string_lossy().into(),
            socket_root: root.to_string_lossy().into(),
            diagnostic_log: root.join("diagnostic.log").to_string_lossy().into(),
            record_cap_bytes: None,
        };
        assert!(validate_spawn(&input).is_ok());
        let mut frame = Vec::new();
        wire::encode(&mut frame, &mut input).unwrap();
        assert_eq!(
            wire::decode::<_, SpawnInput>(frame.as_slice()).unwrap(),
            Some(input.clone())
        );
        if let ChannelSpec::UnixListen { path, .. } = &mut input.launch.channels[1] {
            *path = root.join("escape/tools.sock").to_string_lossy().into();
        }
        assert!(validate_spawn(&input).is_err());
        input.launch.channels[1] = ChannelSpec::UnixListen {
            id: "stderr".into(),
            path: root.join("tools.sock").to_string_lossy().into(),
        };
        assert!(validate_spawn(&input).is_err());
        input.launch.channels[1] = ChannelSpec::UnixListen {
            id: "tools".into(),
            path: root
                .join("x".repeat(MAX_SOCKET_PATH_BYTES))
                .to_string_lossy()
                .into(),
        };
        assert!(validate_spawn(&input).is_err());
        input.launch.channels.pop();
        input.launch.command = "grok".into();
        assert!(validate_spawn(&input).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
