//! WebTransport termination for one Cove server. Only the parent owns grants,
//! session identities, input validation and routing. No credentials on argv/URLs.
use std::{
    collections::HashMap,
    error::Error,
    net::SocketAddr,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, BufReader},
    sync::mpsc,
    time::{sleep, timeout},
};
use wtransport::{endpoint::IncomingSession, Endpoint, Identity, ServerConfig};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;
const HANDSHAKE: Duration = Duration::from_secs(4);
const MAX_LINE: usize = 512;

fn config(addr: SocketAddr) -> Result<(ServerConfig, String)> {
    let identity = Identity::self_signed_builder()
        .subject_alt_names(&["localhost", "127.0.0.1", "::1"])
        .not_before(time::OffsetDateTime::now_utc() - time::Duration::hours(1))
        .validity_days(10)
        .build()?;
    let fingerprint = identity.certificate_chain().as_slice()[0]
        .hash()
        .to_string()
        .replace(':', "");
    let server = ServerConfig::builder()
        .with_bind_address(addr)
        .with_identity(identity)
        .max_idle_timeout(Some(Duration::from_secs(8)))?
        .keep_alive_interval(Some(Duration::from_secs(2)))
        .build();
    Ok((server, fingerprint))
}

// Keep partial reads across select! cancellations. Never allocate a line of
// arbitrary length or accept control characters as part of an IPC record.
async fn line(reader: &mut (impl AsyncBufRead + Unpin), buf: &mut Vec<u8>) -> Result<String> {
    let n = reader
        .take((MAX_LINE + 1 - buf.len()) as u64)
        .read_until(b'\n', buf)
        .await?;
    if n == 0 || buf.pop() != Some(b'\n') || !printable(buf) {
        return Err("invalid line or EOF".into());
    }
    let value = std::str::from_utf8(buf)?.to_string();
    buf.clear();
    Ok(value)
}

fn printable(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.len() <= MAX_LINE && bytes.iter().all(|b| (32..=126).contains(b))
}

async fn serve(
    incoming: IncomingSession,
    id: u64,
    mut commands: mpsc::Receiver<String>,
) -> Result<()> {
    let (connection, mut tx, mut rx) = timeout(HANDSHAKE, async {
        let request = incoming.await?;
        if request.path() != "/cove-input-v1" {
            request.not_found().await;
            return Err("unknown endpoint".into());
        }
        let connection = request.accept().await?;
        let (mut tx, rx) = connection.accept_bi().await?;
        let mut rx = BufReader::new(rx);
        let ticket = line(&mut rx, &mut Vec::new()).await?;
        if ticket.len() != 64 || !ticket.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("missing ticket".into());
        }
        println!("A{id} {ticket}");
        if commands.recv().await.as_deref() != Some("+") {
            return Err("expired ticket".into());
        }
        tx.write_all(b"ready\n").await?;
        Result::Ok((connection, tx, rx))
    })
    .await??;

    let mut partial = Vec::new();
    let mut started = Instant::now();
    let mut received = 0;
    loop {
        let (op, payload) = tokio::select! {
            command = commands.recv() => {
                let Some(command) = command else { break; };
                if let Some(body) = command.strip_prefix("D ") {
                    connection.send_datagram(body.as_bytes())?;
                } else if let Some(body) = command.strip_prefix("R ") {
                    timeout(Duration::from_millis(750), tx.write_all(format!("{body}\n").as_bytes())).await??;
                } else {
                    break;
                }
                continue;
            }
            message = line(&mut rx, &mut partial) => ('R', message?),
            packet = connection.receive_datagram() => {
                let packet = packet?;
                if !printable(&packet) { break; }
                ('D', std::str::from_utf8(&packet)?.to_string())
            }
        };
        if started.elapsed() >= Duration::from_secs(1) {
            started = Instant::now();
            received = 0;
        }
        received += 1;
        if received > 512 {
            break;
        }
        println!("{op}{id} {payload}");
    }
    connection.close(0u32.into(), b"closed");
    Ok(())
}

// Node's "pipe" is a socketpair on Linux. Tokio's generic stdin uses a
// blocking thread for each read. Register the socket with the same reactor
// as QUIC so the return trip from the parent needs no extra thread wakeup.
// Non-socket stdin (e.g. a pipe in a command-line test) uses the portable path.
#[cfg(target_os = "linux")]
fn ipc_socket(
    input: std::os::fd::BorrowedFd<'_>,
) -> std::io::Result<Option<tokio::net::UnixStream>> {
    use std::os::{fd::OwnedFd, unix::fs::FileTypeExt, unix::net::UnixStream};

    let file = std::fs::File::from(input.try_clone_to_owned()?);
    if !file.metadata()?.file_type().is_socket() {
        return Ok(None);
    }
    let socket = UnixStream::from(OwnedFd::from(file));
    if socket.peer_addr().is_err() {
        return Ok(None);
    }
    let source = socket.try_clone()?;
    socket.set_nonblocking(true)?;
    match tokio::net::UnixStream::from_std(source) {
        Ok(reader) => Ok(Some(reader)),
        Err(_) => {
            // Duplicated socket descriptors share the nonblocking bit.
            socket.set_nonblocking(false)?;
            Ok(None)
        }
    }
}

fn commands() -> std::io::Result<Box<dyn tokio::io::AsyncRead + Unpin>> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsFd;
        if let Some(socket) = ipc_socket(std::io::stdin().as_fd())? {
            return Ok(Box::new(socket));
        }
    }
    Ok(Box::new(tokio::io::stdin()))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let addr: SocketAddr = std::env::args().nth(1).ok_or("missing address")?.parse()?;
    let (initial, fingerprint) = config(addr)?;
    let server = Endpoint::server(initial)?;
    println!("H{} {fingerprint}", server.local_addr()?.port());
    let mut pipes: HashMap<u64, mpsc::Sender<String>> = HashMap::new();
    let (done, mut completed) = mpsc::channel(128);
    let mut next = 0u64;
    let mut stdin = BufReader::new(commands()?);
    let mut partial = Vec::new();
    let rotate = Duration::from_secs(7 * 86400);
    let rotation = sleep(rotate);
    tokio::pin!(rotation);
    loop {
        tokio::select! {
            _ = &mut rotation => {
                let (new, fingerprint) = config(addr)?;
                server.reload_config(new, false)?;
                println!("H{} {fingerprint}", server.local_addr()?.port());
                rotation.as_mut().reset(tokio::time::Instant::now() + rotate);
            }
            incoming = server.accept() => {
                if pipes.len() >= 128 {
                    incoming.refuse();
                    continue;
                }
                if !incoming.remote_address_validated() {
                    incoming.retry();
                    continue;
                }
                next += 1;
                let id = next;
                let (outgoing, commands) = mpsc::channel(32);
                pipes.insert(id, outgoing);
                let finished = done.clone();
                tokio::spawn(async move {
                    let _ = serve(incoming, id, commands).await;
                    let _ = finished.send(id).await;
                });
            }
            Some(id) = completed.recv() => {
                pipes.remove(&id);
                println!("X{id}");
            }
            input = line(&mut stdin, &mut partial) => {
                let Ok(input) = input else { break; };
                let (op, rest) = input.split_at(1);
                let (id, body) = rest.split_once(' ').unwrap_or((rest, ""));
                let id = id.parse::<u64>()?;
                if op == "X" {
                    pipes.remove(&id);
                } else if let Some(queue) = pipes.get(&id) {
                    let command = if op == "+" { op.to_string() } else { format!("{op} {body}") };
                    if queue.try_send(command).is_err() && op != "D" {
                        pipes.remove(&id);
                    }
                }
            }
        }
    }
    server.close(0u32.into(), b"shutdown");
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::{fd::AsFd, unix::net::UnixStream};

    #[tokio::test(flavor = "current_thread")]
    async fn socket_commands_survive_partial_reads_and_cancellation() {
        let (input, mut parent) = UnixStream::pair().unwrap();
        let mut rx = BufReader::new(ipc_socket(input.as_fd()).unwrap().unwrap());
        let mut partial = Vec::new();
        parent.write_all(b"D1 part").unwrap();
        assert!(
            timeout(Duration::from_millis(20), line(&mut rx, &mut partial))
                .await
                .is_err()
        );
        assert_eq!(partial, b"D1 part");
        parent.write_all(b"ial\nR1 release\nX1\n").unwrap();
        drop(parent);
        for expected in ["D1 partial", "R1 release", "X1"] {
            assert_eq!(line(&mut rx, &mut partial).await.unwrap(), expected);
        }
        assert!(line(&mut rx, &mut partial).await.is_err());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn socket_input_still_rejects_oversized_records() {
        let (input, mut parent) = UnixStream::pair().unwrap();
        let mut rx = BufReader::new(ipc_socket(input.as_fd()).unwrap().unwrap());
        parent.write_all(&[b'a'; MAX_LINE + 1]).unwrap();
        assert!(line(&mut rx, &mut Vec::new()).await.is_err());
    }

    #[test]
    fn non_socket_input_keeps_the_standard_reader() {
        let file = std::fs::File::open("/dev/null").unwrap();
        assert!(ipc_socket(file.as_fd()).unwrap().is_none());
    }
}
