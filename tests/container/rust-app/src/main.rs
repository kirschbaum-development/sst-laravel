//! A stand-in for a Laravel Rust app's binary, for the container tests:
//! the same commands and environment variables, and the same behaviour
//! when it's told to stop, without the framework, so it builds in seconds.
//!
//! - `app` serves HTTP on SERVER_HOST:SERVER_PORT: `/up`, `/env/<NAME>` (a
//!   variable of the process), and `/file/<path>` (a file under the app).
//! - `app queue:work [...]` works "jobs" until SIGTERM, then finishes the one
//!   it runs (3 seconds) and writes storage/app/queue-finished.
//! - `app schedule:work` writes storage/app/scheduler-ran.
//! - `app migrate --force` writes storage/app/migrated.
//! - `app marker` prints MARKER.
//! - `STUB_IGNORE_TERM=1` makes the server ignore SIGTERM, as a stuck process.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

static STOP: AtomicBool = AtomicBool::new(false);
/// What `app marker` prints: the tests change it to check a rebuild.
const MARKER: &str = "original";
const SIGTERM: i32 = 15;
const SIG_IGN: usize = 1;

extern "C" {
    fn signal(signum: i32, handler: usize) -> usize;
}

extern "C" fn on_term(_: i32) {
    STOP.store(true, Ordering::SeqCst);
}

fn trap_term() {
    unsafe { signal(SIGTERM, on_term as extern "C" fn(i32) as usize) };
}

fn marker(name: &str, content: &str) {
    std::fs::write(format!("storage/app/{name}"), content).expect("storage is writable");
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    match args.first().map(String::as_str) {
        None | Some("serve") => serve(),
        Some("queue:work") => {
            trap_term();
            println!("Processing jobs from {:?}. Press Ctrl+C to stop.", &args[1..]);
            marker("queue-started", &args[1..].join(" "));
            while !STOP.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(100));
            }
            println!("Finishing the job in progress.");
            std::thread::sleep(Duration::from_secs(3));
            marker("queue-finished", "done");
        }
        Some("schedule:work") => {
            trap_term();
            println!("Running scheduled tasks every minute. Press Ctrl+C to stop.");
            marker("scheduler-ran", "yes");
            while !STOP.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        Some("marker") => println!("{MARKER}"),
        Some("migrate") => {
            println!("1 migration ran.");
            marker("migrated", &args[1..].join(" "));
        }
        Some(command) => {
            eprintln!("Command \"{command}\" is not defined.");
            std::process::exit(1);
        }
    }
}

fn serve() {
    if std::env::var("STUB_IGNORE_TERM").as_deref() == Ok("1") {
        unsafe { signal(SIGTERM, SIG_IGN) };
    }

    let host = std::env::var("SERVER_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let port = std::env::var("SERVER_PORT").unwrap_or_else(|_| "8000".into());
    let listener = TcpListener::bind(format!("{host}:{port}")).expect("the port is free");
    println!("Server running at `http://{host}:{port}`. Press Ctrl+C to stop.");

    for stream in listener.incoming().flatten() {
        let mut stream = stream;
        let mut line = String::new();
        if BufReader::new(&stream).read_line(&mut line).is_err() {
            continue;
        }
        let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
        let (status, body) = if path == "/up" {
            ("200 OK", "up".to_string())
        } else if let Some(name) = path.strip_prefix("/env/") {
            match std::env::var(name) {
                Ok(value) => ("200 OK", value),
                Err(_) => ("404 Not Found", String::new()),
            }
        } else if let Some(file) = path.strip_prefix("/file/") {
            match std::fs::read_to_string(file) {
                Ok(content) => ("200 OK", content),
                Err(_) => ("404 Not Found", String::new()),
            }
        } else {
            ("404 Not Found", String::new())
        };
        let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    }
}
