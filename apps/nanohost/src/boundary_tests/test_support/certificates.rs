//! A private CA, a server certificate and a small TLS server for Host transport tests.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{ServerConfig, ServerConnection};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::session::TlsTrustMaterial;

/// Own attempt-local CA and leaf material; no fixture reaches a host or installed service.
pub(crate) struct Certificates(PathBuf);

impl Certificates {
    pub(crate) fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "nanohost-tls-io-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&root).expect("private TLS fixture directory");
        let fixture = Self(root);
        std::fs::write(fixture.0.join("leaf.ext"), b"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:fixture.local,DNS:localhost\n").unwrap();
        fixture.openssl(&[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=Fixture CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
            "-keyout",
            "ca.key",
            "-out",
            "ca.pem",
        ]);
        fixture.openssl(&[
            "req",
            "-new",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-subj",
            "/CN=fixture.local",
            "-keyout",
            "leaf.key",
            "-out",
            "leaf.csr",
        ]);
        fixture.openssl(&[
            "x509",
            "-req",
            "-in",
            "leaf.csr",
            "-CA",
            "ca.pem",
            "-CAkey",
            "ca.key",
            "-CAcreateserial",
            "-days",
            "1",
            "-extfile",
            "leaf.ext",
            "-out",
            "leaf.pem",
        ]);
        fixture
    }

    /// The Host trusts only this private CA.
    pub(crate) fn trust(&self) -> TlsTrustMaterial {
        TlsTrustMaterial::ConfiguredRef {
            reference: self.path("ca.pem"),
        }
    }

    pub(crate) fn path(&self, name: &str) -> String {
        self.0.join(name).to_str().unwrap().to_owned()
    }

    /// A TLS server for `localhost` and `fixture.local` that speaks only HTTP/2.
    pub(crate) fn server(&self) -> ServerConnection {
        let cert = CertificateDer::from_pem_file(self.0.join("leaf.pem")).unwrap();
        let key = PrivateKeyDer::from_pem_file(self.0.join("leaf.key")).unwrap();
        let mut config =
            ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert], key)
                .unwrap();
        config.alpn_protocols = vec![b"h2".to_vec()];
        // `first_plaintext` does not read while it writes, so it must not owe a ticket after the
        // handshake.
        config.send_tls13_tickets = 0;
        ServerConnection::new(Arc::new(config)).unwrap()
    }

    fn openssl(&self, arguments: &[&str]) {
        assert!(
            Command::new("openssl")
                .args(arguments)
                .current_dir(&self.0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("OpenSSL fixture process")
                .success(),
            "OpenSSL fixture certificate generation"
        );
    }
}

impl Drop for Certificates {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Serves TLS until the client sends application data, and returns its first bytes.
///
/// The error says why the client never came that far.
pub(crate) async fn first_plaintext<IO>(
    io: &mut IO,
    server: &mut ServerConnection,
) -> Result<Vec<u8>, String>
where
    IO: AsyncRead + AsyncWrite + Unpin,
{
    let mut input = [0; 4096];
    loop {
        while server.wants_write() {
            let mut output = Vec::new();
            server.write_tls(&mut output).unwrap();
            io.write_all(&output)
                .await
                .map_err(|error| error.to_string())?;
        }
        let mut plaintext = Vec::new();
        let _ = server.reader().read_to_end(&mut plaintext);
        if !plaintext.is_empty() {
            return Ok(plaintext);
        }
        let count = io
            .read(&mut input)
            .await
            .map_err(|error| error.to_string())?;
        if count == 0 {
            return Err("the client closed the connection".into());
        }
        let mut received = &input[..count];
        while !received.is_empty() {
            server.read_tls(&mut received).unwrap();
            server
                .process_new_packets()
                .map_err(|error| error.to_string())?;
        }
    }
}
