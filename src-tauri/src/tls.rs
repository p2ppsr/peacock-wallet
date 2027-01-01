use std::{
    fs,
    io::BufReader,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    path::PathBuf,
    sync::Arc,
};

#[cfg(any(target_os = "linux", target_os = "windows"))]
use std::path::Path;
#[cfg(target_os = "linux")]
use std::{env, process::Command};

#[cfg(target_os = "macos")]
mod macos_quit;
#[cfg(target_os = "macos")]
pub(crate) mod macos_trust;

#[cfg(target_os = "windows")]
mod windows_trust;

use rcgen::{Certificate, CertificateParams, DistinguishedName, DnType, IsCa, KeyPair, SanType};
use rustls::{Certificate as RustlsCertificate, PrivateKey, ServerConfig};
use tauri::{AppHandle, Manager};

const CERT_LABEL: &str = "User Wallet Localhost";
const CERT_FILE: &str = "metanet-localhost.pem";
const KEY_FILE: &str = "metanet-localhost-key.pem";
const CERT_DER_FILE: &str = "metanet-localhost.der";

pub struct LocalhostTls {
    pub server_config: Arc<ServerConfig>,
}

#[derive(Clone)]
struct CertPaths {
    cert_path: PathBuf,
    key_path: PathBuf,
    cert_der_path: PathBuf,
}

pub fn ensure_localhost_tls(app: &AppHandle) -> Result<LocalhostTls, String> {
    let mut cert_dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    cert_dir.push("certificates");
    fs::create_dir_all(&cert_dir).map_err(|e| e.to_string())?;

    let cert_path = cert_dir.join(CERT_FILE);
    let key_path = cert_dir.join(KEY_FILE);
    let cert_der_path = cert_dir.join(CERT_DER_FILE);

    let paths = CertPaths {
        cert_path: cert_path.clone(),
        key_path: key_path.clone(),
        cert_der_path: cert_der_path.clone(),
    };

    let newly_created = !cert_path.exists() || !key_path.exists();
    if newly_created {
        generate_certificate(&paths)?;
    }

    let (server_config, _served_certificate) = load_rustls_config(&paths)?;
    #[cfg(target_os = "macos")]
    if let Err(error) = macos_trust::register(app, _served_certificate) {
        eprintln!("Could not enable the secure browser connection menu: {error}");
    }
    #[cfg(not(target_os = "macos"))]
    trust_certificate(&paths, newly_created)?;

    Ok(LocalhostTls { server_config })
}

fn generate_certificate(paths: &CertPaths) -> Result<(), String> {
    let mut params = CertificateParams::new(vec!["localhost".to_string()]);
    params.subject_alt_names = vec![
        SanType::DnsName("localhost".into()),
        SanType::IpAddress(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))),
        SanType::IpAddress(IpAddr::V6(Ipv6Addr::LOCALHOST)),
    ];
    params.alg = &rcgen::PKCS_ECDSA_P256_SHA256;
    params.is_ca = IsCa::ExplicitNoCa;

    let mut distinguished_name = DistinguishedName::new();
    distinguished_name.push(DnType::CommonName, CERT_LABEL);
    params.distinguished_name = distinguished_name;

    let key_pair = KeyPair::generate(&rcgen::PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("failed to generate keypair: {e}"))?;
    params.key_pair = Some(key_pair);

    let cert = Certificate::from_params(params)
        .map_err(|e| format!("failed to build certificate params: {e}"))?;

    // ECDSA certificate serialization signs again each time. Encode the one
    // certificate into both formats so every platform trusts the served leaf.
    let cert_der = cert
        .serialize_der()
        .map_err(|e| format!("failed to serialize certificate der: {e}"))?;
    let cert_pem = pem::encode(&pem::Pem::new("CERTIFICATE", cert_der.clone()));
    let key_pem = cert.serialize_private_key_pem();

    fs::write(&paths.cert_path, cert_pem)
        .map_err(|e| format!("failed to write certificate: {e}"))?;
    fs::write(&paths.key_path, key_pem).map_err(|e| format!("failed to write private key: {e}"))?;
    fs::write(&paths.cert_der_path, cert_der)
        .map_err(|e| format!("failed to write certificate der: {e}"))?;

    Ok(())
}

fn load_rustls_config(paths: &CertPaths) -> Result<(Arc<ServerConfig>, Vec<u8>), String> {
    let cert_file =
        fs::File::open(&paths.cert_path).map_err(|e| format!("failed to open certificate: {e}"))?;
    let mut cert_reader = BufReader::new(cert_file);
    let cert_chain = rustls_pemfile::certs(&mut cert_reader)
        .map_err(|e| format!("failed to parse certificate: {e}"))?
        .into_iter()
        .map(RustlsCertificate)
        .collect::<Vec<_>>();

    let served_certificate = cert_chain
        .first()
        .ok_or_else(|| "parsed certificate chain is empty".to_string())?
        .0
        .clone();

    let key_file =
        fs::File::open(&paths.key_path).map_err(|e| format!("failed to open private key: {e}"))?;
    let mut key_reader = BufReader::new(key_file);
    let mut keys = rustls_pemfile::pkcs8_private_keys(&mut key_reader)
        .map_err(|e| format!("failed to parse private key: {e}"))?;

    if keys.is_empty() {
        let key_file = fs::File::open(&paths.key_path)
            .map_err(|e| format!("failed to reopen key for RSA parsing: {e}"))?;
        keys = rustls_pemfile::rsa_private_keys(&mut BufReader::new(key_file))
            .map_err(|e| format!("failed to parse rsa private key: {e}"))?;
    }

    let key_bytes = keys
        .into_iter()
        .next()
        .ok_or_else(|| "no private key found".to_string())?;
    let key = PrivateKey(key_bytes);

    let config = ServerConfig::builder()
        .with_safe_defaults()
        .with_no_client_auth()
        .with_single_cert(cert_chain, key)
        .map_err(|e| format!("failed to build rustls config: {e}"))?;

    let config = Arc::new(config);
    validate_serving_pair(config.clone(), &served_certificate)?;

    // Repair the public export on existing installations without rotating the
    // certificate or private key. Validate the serving pair before repair.
    if fs::read(&paths.cert_der_path).ok().as_deref() != Some(served_certificate.as_slice()) {
        fs::write(&paths.cert_der_path, &served_certificate)
            .map_err(|e| format!("failed to repair certificate der: {e}"))?;
    }

    Ok((config, served_certificate))
}

/// Use the installed TLS implementation to verify this local serving pair. No
/// sockets, trust-store writes or external services are involved. A successful
/// constructor alone does not match certificates and keys in rustls 0.21.
fn validate_serving_pair(config: Arc<ServerConfig>, certificate: &[u8]) -> Result<(), String> {
    use rustls::{ClientConfig, ClientConnection, RootCertStore, ServerConnection, ServerName};
    let check = || -> Result<(), Box<dyn std::error::Error>> {
        let mut roots = RootCertStore::empty();
        roots.add(&RustlsCertificate(certificate.to_vec()))?;
        let client_config = ClientConfig::builder()
            .with_safe_defaults()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let mut client =
            ClientConnection::new(Arc::new(client_config), ServerName::try_from("localhost")?)?;
        let mut server = ServerConnection::new(config)?;
        let mut hello = Vec::new();
        client.write_tls(&mut hello)?;
        server.read_tls(&mut hello.as_slice())?;
        server.process_new_packets()?;
        let mut reply = Vec::new();
        server.write_tls(&mut reply)?;
        client.read_tls(&mut reply.as_slice())?;
        client.process_new_packets()?;
        if client.is_handshaking()
            || client.peer_certificates().and_then(|chain| chain.first())
                != Some(&RustlsCertificate(certificate.to_vec()))
        {
            return Err("The local TLS handshake did not verify the served certificate".into());
        }
        Ok(())
    };
    check().map_err(|_| "The local HTTPS certificate and private key could not be verified. Existing files were kept.".to_string())
}

#[cfg(not(target_os = "macos"))]
fn trust_certificate(paths: &CertPaths, _newly_created: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let cert_der = paths.cert_der_path.clone();
        if let Err(error) = request_platform_trust(move || trust_on_windows(&cert_der)) {
            eprintln!("could not start the Windows certificate trust request: {error}");
        }
    }

    #[cfg(target_os = "linux")]
    {
        trust_on_linux(&paths.cert_path, _newly_created)?;
    }

    Ok(())
}

// A native trust prompt can remain open for the entire wallet session.
#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn request_platform_trust(request: impl FnOnce() + Send + 'static) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("wallet-localhost-trust".into())
        .spawn(request)
        .map(drop)
}

#[cfg(target_os = "windows")]
fn trust_on_windows(cert_der: &Path) {
    // Use the current-user store and let Windows present its usual consent prompt.
    // Retrying on startup also repairs installations that previously used the machine store.
    match windows_trust::request(cert_der) {
        Ok(0) => {}
        Ok(status) => eprintln!("Windows certificate trust was not granted ({status})"),
        Err(error) => eprintln!("could not request Windows localhost certificate trust: {error}"),
    }
}

#[cfg(target_os = "linux")]
fn trust_on_linux(cert_path: &Path, newly_created: bool) -> Result<(), String> {
    let home = env::var("HOME").map_err(|e| format!("failed to resolve HOME: {e}"))?;
    let mut local_store = PathBuf::from(&home);
    local_store.push(".local/share/ca-certificates");

    if let Err(e) = fs::create_dir_all(&local_store) {
        eprintln!("failed to prepare local CA directory: {e}");
    } else {
        let target = local_store.join("metanet-localhost.crt");
        if newly_created || !target.exists() {
            if let Err(e) = fs::copy(cert_path, &target) {
                eprintln!("failed to copy certificate into local CA store: {e}");
            }
        }
    }

    // Attempt to update the user's trust store with p11-kit trust tool if available.
    if command_exists("trust") {
        let store_arg = format!("--store={}/.local/share/ca-certificates", home);
        let status = Command::new("trust")
            .arg("anchor")
            .arg(store_arg)
            .arg(cert_path)
            .status();
        if let Err(e) = status {
            eprintln!("failed to execute trust tool: {e}");
        }
    }

    trust_chrome_on_linux(cert_path)?;
    Ok(())
}

#[cfg(target_os = "linux")]
fn trust_chrome_on_linux(cert_path: &Path) -> Result<(), String> {
    let home = env::var("HOME").map_err(|e| format!("failed to resolve HOME: {e}"))?;
    let mut nss_dir = PathBuf::from(&home);
    nss_dir.push(".pki/nssdb");

    if !nss_dir.exists() {
        // Nothing to do if NSS database is missing.
        return Ok(());
    }

    if !command_exists("certutil") {
        eprintln!("certutil not found; cannot add certificate to Chrome NSS store");
        return Ok(());
    }

    let db_path = format!("sql:{}", nss_dir.to_string_lossy());
    let label = CERT_LABEL;

    // Remove any existing certificate with the same label.
    let _ = Command::new("certutil")
        .arg("-d")
        .arg(&db_path)
        .arg("-D")
        .arg("-n")
        .arg(label)
        .status();

    let status = Command::new("certutil")
        .arg("-d")
        .arg(&db_path)
        .arg("-A")
        .arg("-t")
        .arg("TCP,TCP,TC")
        .arg("-n")
        .arg(label)
        .arg("-i")
        .arg(cert_path)
        .status();

    match status {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => {
            eprintln!(
                "failed to install certificate into Chrome NSS store (code {})",
                status
            );
            Ok(())
        }
        Err(e) => {
            eprintln!("failed to execute certutil: {e}");
            Ok(())
        }
    }
}

#[cfg(target_os = "linux")]
fn command_exists(command: &str) -> bool {
    Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {} >/dev/null 2>&1", command))
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::{ClientConfig, ClientConnection, RootCertStore, ServerConnection, ServerName};
    use std::{sync::mpsc, thread, time::Duration};

    fn temporary_certificate_paths(root: &std::path::Path) -> CertPaths {
        CertPaths {
            cert_path: root.join(CERT_FILE),
            key_path: root.join(KEY_FILE),
            cert_der_path: root.join(CERT_DER_FILE),
        }
    }

    #[test]
    fn generated_der_sidecar_is_exactly_the_served_pem_leaf() {
        let temp = tempfile::tempdir().unwrap();
        let paths = temporary_certificate_paths(temp.path());
        generate_certificate(&paths).unwrap();
        let mut pem = BufReader::new(fs::File::open(&paths.cert_path).unwrap());
        let served = rustls_pemfile::certs(&mut pem).unwrap().remove(0);
        assert_eq!(
            fs::read(&paths.cert_der_path).unwrap(),
            served,
            "Generation must match before the loader can repair an old sidecar"
        );
        let (_, loaded) = load_rustls_config(&paths).unwrap();
        assert_eq!(loaded, served);
    }

    #[test]
    fn persisted_der_repair_preserves_the_certificate_and_private_key() {
        let temp = tempfile::tempdir().unwrap();
        let paths = temporary_certificate_paths(temp.path());
        generate_certificate(&paths).unwrap();
        let pem = fs::read(&paths.cert_path).unwrap();
        let key = fs::read(&paths.key_path).unwrap();
        fs::write(&paths.cert_der_path, b"old unrelated public certificate").unwrap();
        let (_, served) = load_rustls_config(&paths).unwrap();
        assert_eq!(
            fs::read(&paths.cert_der_path).unwrap(),
            served,
            "Repair only the public sidecar from the certificate actually served"
        );
        assert_eq!(fs::read(&paths.cert_path).unwrap(), pem);
        assert_eq!(fs::read(&paths.key_path).unwrap(), key);
        fs::remove_file(&paths.cert_der_path).unwrap();
        let (_, served_again) = load_rustls_config(&paths).unwrap();
        assert_eq!(fs::read(&paths.cert_der_path).unwrap(), served_again);
        assert_eq!(served, served_again);
        assert_eq!(fs::read(&paths.cert_path).unwrap(), pem);
        assert_eq!(fs::read(&paths.key_path).unwrap(), key);
    }

    #[test]
    fn invalid_serving_certificate_does_not_repair_a_public_export() {
        let temp = tempfile::tempdir().unwrap();
        let paths = temporary_certificate_paths(temp.path());
        generate_certificate(&paths).unwrap();
        fs::write(&paths.cert_path, b"invalid certificate").unwrap();
        let sidecar = b"retained public export";
        fs::write(&paths.cert_der_path, sidecar).unwrap();
        let key = fs::read(&paths.key_path).unwrap();
        assert!(load_rustls_config(&paths).is_err());
        assert_eq!(fs::read(&paths.cert_der_path).unwrap(), sidecar);
        assert_eq!(fs::read(&paths.key_path).unwrap(), key);
    }

    #[test]
    fn mismatched_valid_key_does_not_repair_the_public_export() {
        let temp = tempfile::tempdir().unwrap();
        let paths = temporary_certificate_paths(temp.path());
        generate_certificate(&paths).unwrap();
        let pem = fs::read(&paths.cert_path).unwrap();
        let other_key = KeyPair::generate(&rcgen::PKCS_ECDSA_P256_SHA256)
            .unwrap()
            .serialize_pem();
        fs::write(&paths.key_path, other_key.as_bytes()).unwrap();
        let sidecar = b"preserve this public export on invalid pair";
        fs::write(&paths.cert_der_path, sidecar).unwrap();
        assert!(load_rustls_config(&paths).is_err());
        assert_eq!(fs::read(&paths.cert_der_path).unwrap(), sidecar);
        assert_eq!(fs::read(&paths.cert_path).unwrap(), pem);
        assert_eq!(fs::read(&paths.key_path).unwrap(), other_key.as_bytes());
    }

    #[test]
    fn invalid_der_inside_pem_does_not_repair_the_public_export() {
        let temp = tempfile::tempdir().unwrap();
        let paths = temporary_certificate_paths(temp.path());
        generate_certificate(&paths).unwrap();
        let invalid = pem::encode(&pem::Pem::new("CERTIFICATE", b"invalid DER".to_vec()));
        fs::write(&paths.cert_path, &invalid).unwrap();
        let key = fs::read(&paths.key_path).unwrap();
        let sidecar = b"preserve previous public export";
        fs::write(&paths.cert_der_path, sidecar).unwrap();
        assert!(load_rustls_config(&paths).is_err());
        assert_eq!(fs::read(&paths.cert_der_path).unwrap(), sidecar);
        assert_eq!(fs::read(&paths.cert_path).unwrap(), invalid.as_bytes());
        assert_eq!(fs::read(&paths.key_path).unwrap(), key);
    }

    #[test]
    fn localhost_https_requires_trust_in_the_certificate_sent_for_consent() {
        let temp = tempfile::tempdir().unwrap();
        let paths = CertPaths {
            cert_path: temp.path().join(CERT_FILE),
            key_path: temp.path().join(KEY_FILE),
            cert_der_path: temp.path().join(CERT_DER_FILE),
        };
        generate_certificate(&paths).unwrap();
        // Existing installations can have a DER export different from the PEM
        // leaf used for HTTPS. A macOS trust decision must refer to the latter.
        fs::write(&paths.cert_der_path, b"unused export").unwrap();
        let (config, leaf) = load_rustls_config(&paths).unwrap();
        let client_handshake = |roots: RootCertStore| {
            let client = ClientConfig::builder()
                .with_safe_defaults()
                .with_root_certificates(roots)
                .with_no_client_auth();
            let mut client =
                ClientConnection::new(Arc::new(client), ServerName::try_from("localhost").unwrap())
                    .unwrap();
            let mut server = ServerConnection::new(config.clone()).unwrap();
            let mut hello = Vec::new();
            client.write_tls(&mut hello).unwrap();
            server.read_tls(&mut hello.as_slice()).unwrap();
            server.process_new_packets().unwrap();
            let mut reply = Vec::new();
            server.write_tls(&mut reply).unwrap();
            client.read_tls(&mut reply.as_slice()).unwrap();
            client.process_new_packets()?;
            Ok::<_, rustls::Error>(client.peer_certificates().unwrap()[0].clone())
        };
        assert!(matches!(
            client_handshake(RootCertStore::empty()),
            Err(rustls::Error::InvalidCertificate(
                rustls::CertificateError::UnknownIssuer
            ))
        ));
        let mut roots = RootCertStore::empty();
        let approved_leaf = RustlsCertificate(leaf);
        roots.add(&approved_leaf).unwrap();
        assert_eq!(client_handshake(roots).unwrap(), approved_leaf);
    }

    #[test]
    fn startup_returns_before_certificate_consent_is_answered() {
        let (prompt_started, started) = mpsc::channel();
        let (answer, wait_for_answer) = mpsc::channel();
        let (startup_returned, returned) = mpsc::channel();
        let (worker_finished, finished) = mpsc::channel();
        let caller = thread::spawn(move || {
            request_platform_trust(move || {
                prompt_started.send(()).unwrap();
                wait_for_answer.recv().unwrap();
                worker_finished.send(()).unwrap();
            })
            .unwrap();
            startup_returned.send(()).unwrap();
        });
        let timeout = Duration::from_secs(5);
        started
            .recv_timeout(timeout)
            .expect("trust request started");
        let before_consent = returned.recv_timeout(timeout);
        answer.send(()).unwrap();
        finished
            .recv_timeout(timeout)
            .expect("trust request finished");
        caller.join().unwrap();
        before_consent.expect("wallet startup must return while system consent is pending");
    }
}
