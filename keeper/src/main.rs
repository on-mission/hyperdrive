use hyper_keeper::os;
use std::{env, process::ExitCode};

fn main() -> ExitCode {
    match env::args().nth(1).as_deref() {
        Some("generate-types") if env::args().len() == 2 => {
            print!("{}", hyper_keeper::protocol::typescript());
            ExitCode::SUCCESS
        }
        Some(flag) if flag == os::BOOTSTRAP_FLAG && env::args().len() == 3 => {
            let pipe = match env::args().nth(2).map(|v| os::bootstrap_stream(&v)) {
                Some(Ok(pipe)) => pipe,
                _ => return ExitCode::FAILURE,
            };
            match hyper_keeper::server::run(pipe) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("keeper failed: {error}");
                    ExitCode::FAILURE
                }
            }
        }
        _ => {
            eprintln!("usage: hyper-keeper generate-types");
            ExitCode::FAILURE
        }
    }
}
