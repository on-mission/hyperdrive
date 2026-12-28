//! A lease generation fences prior owners; the control connection is what
//! proves ownership to the keeper. The host store lock is a separate layer.
use crate::protocol::{Counter, Refusal, Request, PROTOCOL_VERSION};

/// Assigned by the control server when it accepts a connection. Never reuse
/// IDs during a keeper process lifetime.
pub type ControlConnection = u64;

pub struct Leases {
    max_epoch_seen: Counter,
    writer: Option<(ControlConnection, Counter)>,
}

impl Leases {
    pub fn new(max_epoch_seen: Counter) -> Self {
        Self {
            max_epoch_seen,
            writer: None,
        }
    }

    /// The server marks a connection identified only after sending Identity.
    /// persist must durably store the new maximum before the grant is visible.
    pub fn acquire<E>(
        &mut self,
        connection: ControlConnection,
        identified: bool,
        protocol_version: u32,
        epoch: Counter,
        persist: impl FnOnce(Counter) -> Result<(), E>,
    ) -> Result<Result<(), Refusal>, E> {
        if !identified {
            return Ok(Err(Refusal::NotIdentified));
        }
        if protocol_version != PROTOCOL_VERSION {
            return Ok(Err(Refusal::IncompatibleProtocol {
                keeper: PROTOCOL_VERSION,
            }));
        }
        if epoch <= self.max_epoch_seen {
            return Ok(Err(Refusal::StaleEpoch {
                max_epoch_seen: self.max_epoch_seen,
            }));
        }
        persist(epoch)?;
        self.max_epoch_seen = epoch;
        self.writer = Some((connection, epoch));
        Ok(Ok(()))
    }

    /// Validate control requests before dispatch. Acquire has a separate path.
    pub fn authorize(
        &self,
        connection: ControlConnection,
        request: &Request,
    ) -> Result<(), Refusal> {
        let epoch = match request {
            Request::Identify | Request::Watch { .. } | Request::Acquire { .. } => return Ok(()),
            Request::Release { epoch }
            | Request::Write { epoch, .. }
            | Request::Note { epoch, .. }
            | Request::Ack { epoch, .. }
            | Request::Stop { epoch, .. } => *epoch,
        };
        match self.writer {
            Some((owner, current)) if owner == connection && current == epoch => Ok(()),
            Some((owner, _)) if owner == connection => Err(Refusal::StaleEpoch {
                max_epoch_seen: self.max_epoch_seen,
            }),
            _ => Err(Refusal::LeaseRequired),
        }
    }

    /// Use after an authorized Release or on connection EOF.
    pub fn disconnect(&mut self, connection: ControlConnection) {
        if self.writer.is_some_and(|(owner, _)| owner == connection) {
            self.writer = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_notes_acks_and_stop_require_the_owning_connection() {
        let mut leases = Leases::new(Counter::default());
        let epoch = Counter::try_from(1).unwrap();
        let acquire = leases.acquire(10, true, PROTOCOL_VERSION, epoch, |_| Ok::<_, ()>(()));
        assert_eq!(acquire, Ok(Ok(())));
        let requests = [
            Request::Write {
                epoch,
                connection: "stdio#0".into(),
                op_id: "w".into(),
                bytes: vec![],
            },
            Request::Note {
                epoch,
                op_id: "n".into(),
                bytes: vec![],
            },
            Request::Ack {
                epoch,
                through: Counter::default(),
                op_id_floor: Counter::default(),
            },
            Request::Stop {
                epoch,
                grace_ms: Counter::default(),
            },
        ];
        for request in requests {
            assert_eq!(leases.authorize(20, &request), Err(Refusal::LeaseRequired));
            assert_eq!(leases.authorize(10, &request), Ok(()));
        }
        leases.disconnect(10);
        assert_eq!(
            leases.acquire(20, true, PROTOCOL_VERSION, epoch, |_| Ok::<_, ()>(())),
            Ok(Err(Refusal::StaleEpoch {
                max_epoch_seen: epoch
            })),
        );
    }

    #[test]
    fn discovery_does_not_grant_ownership() {
        let mut leases = Leases::new(Counter::default());
        assert_eq!(leases.authorize(10, &Request::Identify), Ok(()));
        let epoch = Counter::try_from(1).unwrap();
        assert_eq!(
            leases.acquire(10, true, PROTOCOL_VERSION + 1, epoch, |_| Ok::<_, ()>(())),
            Ok(Err(Refusal::IncompatibleProtocol {
                keeper: PROTOCOL_VERSION
            })),
        );
        assert_eq!(
            leases.acquire(10, true, PROTOCOL_VERSION, epoch, |_| Err(())),
            Err(()),
        );
        assert_eq!(
            leases.authorize(10, &Request::Release { epoch }),
            Err(Refusal::LeaseRequired)
        );
    }
}
