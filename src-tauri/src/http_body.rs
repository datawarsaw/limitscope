//! One shared bounded HTTP response-body reader for every provider and
//! wallet response.
//!
//! Before v0.8.58 each adapter read its response body its own way — most with
//! an unbounded `response.bytes()`, one (Mistral) with a private bounded
//! reader. An unbounded read lets a hostile or broken endpoint stream until
//! memory or the request timeout kills the cycle, and a read that stops
//! early would hand the parser a truncated document that fails as a schema
//! change instead of a transport failure. This module is the single reader
//! every adapter uses now: the body is capped, an oversized body is a
//! structured refusal, and a truncated parse is impossible by construction.
//!
//! The cap is one constant for every adapter. Every payload this app parses
//! is a small JSON document — quota windows, balances, token responses; the
//! largest known shape (Codex credit details) carries its own 128 KiB
//! parse-layer bound on top. 256 KiB gives that largest shape 2x headroom
//! over its parse bound and roughly 10x over the typical few-KB quota
//! payload, while capping what one in-flight response can hold in memory at
//! a quarter megabyte. Adapters map the two failure variants onto their own
//! error vocabulary with their own authored messages, so no user-visible
//! text changes.

/// The single response-body cap shared by every provider and wallet read,
/// in bytes. See the module doc for the justification.
pub(crate) const MAX_BODY_BYTES: usize = 256 * 1024;

/// Why one bounded read failed. Adapters map each variant onto their own
/// error type; the messages stay the adapters' own.
#[derive(Debug)]
pub(crate) enum BodyReadError {
    /// The stream failed mid-read (transport-level: connection reset,
    /// timeout, TLS error).
    Transport(reqwest::Error),
    /// The body exceeded [`MAX_BODY_BYTES`], whether declared up front
    /// (Content-Length) or discovered while streaming. A refusal, never a
    /// truncated read.
    Oversized,
}

/// Reads at most [`MAX_BODY_BYTES`] of the response body, then stops.
///
/// A declared Content-Length above the cap is refused before any byte is
/// read; a body that grows past the cap while streaming is refused at the
/// chunk that would cross it. The bytes returned are always the complete
/// body — a caller either gets all of it or a structured error, never a
/// prefix that could parse as a different document.
pub(crate) async fn read_bounded_body(
    response: reqwest::Response,
) -> Result<Vec<u8>, BodyReadError> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_BODY_BYTES as u64)
    {
        return Err(BodyReadError::Oversized);
    }
    let mut body = Vec::new();
    let mut response = response;
    loop {
        let chunk = response.chunk().await.map_err(BodyReadError::Transport)?;
        let Some(chunk) = chunk else { break };
        if chunk.len() > MAX_BODY_BYTES - body.len() {
            return Err(BodyReadError::Oversized);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    //! Hermetic tests against a minimal loopback HTTP server (std only): no
    //! external network, no new dependencies.
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// Serves exactly one HTTP response on 127.0.0.1 and returns its URL.
    /// `head` is the status line plus headers (terminated by the caller with
    /// a blank line); `chunks` are written as the body, chunked-encoded when
    /// `chunked` is set, raw otherwise.
    fn serve_once(head: &str, chunks: &[Vec<u8>], chunked: bool) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        let head = head.to_string();
        let chunks: Vec<Vec<u8>> = chunks.to_vec();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            // Read the request head; the test client sends no body.
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                match stream.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => request.extend_from_slice(&buffer[..read]),
                    Err(_) => return,
                }
            }
            let mut response = head.into_bytes();
            response.extend_from_slice(b"\r\n");
            if chunked {
                response.extend_from_slice(b"Transfer-Encoding: chunked\r\n\r\n");
                for chunk in &chunks {
                    response.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
                    response.extend_from_slice(chunk);
                    response.extend_from_slice(b"\r\n");
                }
                response.extend_from_slice(b"0\r\n\r\n");
            } else {
                let total: usize = chunks.iter().map(Vec::len).sum();
                response.extend_from_slice(format!("Content-Length: {total}\r\n\r\n").as_bytes());
                for chunk in &chunks {
                    response.extend_from_slice(chunk);
                }
            }
            let _ = stream.write_all(&response);
        });
        format!("http://127.0.0.1:{port}/")
    }

    async fn get(url: &str) -> reqwest::Response {
        reqwest::Client::new()
            .get(url)
            .send()
            .await
            .expect("loopback response")
    }

    #[tokio::test]
    async fn reads_a_small_body_completely() {
        let url = serve_once("HTTP/1.1 200 OK", &[b"{\"a\":1}".to_vec()], false);
        let body = read_bounded_body(get(&url).await)
            .await
            .expect("small body reads");
        assert_eq!(body, b"{\"a\":1}");
    }

    #[tokio::test]
    async fn reads_a_chunked_body_completely() {
        let url = serve_once(
            "HTTP/1.1 200 OK",
            &[b"{\"a\":".to_vec(), b"1}".to_vec()],
            true,
        );
        let body = read_bounded_body(get(&url).await)
            .await
            .expect("chunked body reads");
        assert_eq!(body, b"{\"a\":1}");
    }

    #[tokio::test]
    async fn accepts_a_body_exactly_at_the_cap() {
        let payload = vec![b'x'; MAX_BODY_BYTES];
        let url = serve_once("HTTP/1.1 200 OK", &[payload], false);
        let body = read_bounded_body(get(&url).await)
            .await
            .expect("exact cap reads");
        assert_eq!(body.len(), MAX_BODY_BYTES);
    }

    #[tokio::test]
    async fn refuses_a_declared_content_length_above_the_cap_before_reading() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buffer = [0u8; 1024];
            let _ = stream.read(&mut buffer);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                MAX_BODY_BYTES as u64 + 1
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&vec![b'x'; 8]);
        });
        let error = read_bounded_body(get(&format!("http://127.0.0.1:{port}/")).await)
            .await
            .expect_err("declared length above the cap is refused");
        assert!(matches!(error, BodyReadError::Oversized));
    }

    #[tokio::test]
    async fn refuses_a_body_that_grows_past_the_cap_mid_stream() {
        let half = MAX_BODY_BYTES / 2;
        let url = serve_once(
            "HTTP/1.1 200 OK",
            &[vec![b'x'; half], vec![b'x'; half], vec![b'x'; half]],
            true,
        );
        let error = read_bounded_body(get(&url).await)
            .await
            .expect_err("the third chunk crosses the cap");
        assert!(matches!(error, BodyReadError::Oversized));
    }

    #[tokio::test]
    async fn a_transport_failure_mid_stream_is_not_an_oversized_refusal() {
        // The server declares a body, sends part of it, then drops the
        // connection: the read fails as a transport error, not as a
        // truncated success.
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buffer = [0u8; 1024];
            let _ = stream.read(&mut buffer);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort",
            );
            // Dropping the stream here cuts the body short.
        });
        let error = read_bounded_body(get(&format!("http://127.0.0.1:{port}/")).await)
            .await
            .expect_err("a cut-short body is an error");
        assert!(matches!(error, BodyReadError::Transport(_)));
    }
}
