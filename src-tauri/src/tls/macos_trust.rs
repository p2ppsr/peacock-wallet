//! Request the same login-keychain import and administrator trust as macOS
//! security add-trusted-cert -d -r trustRoot, inside the wallet's lifetime.
use super::request_platform_trust;
use security_framework::{
    base::Result as SecurityResult,
    certificate::SecCertificate,
    os::macos::keychain::SecKeychain,
    trust_settings::{Domain, TrustSettings},
};
use security_framework_sys::base::{
    errSecDuplicateItem, errSecItemNotFound, errSecNoTrustSettings,
};
use std::{env, path::PathBuf};

pub(super) fn start(served_certificate: Vec<u8>) -> std::io::Result<()> {
    request_platform_trust(move || {
        if let Err(err) = install(served_certificate) {
            eprintln!("macOS did not enable system trust for local HTTPS: {err}");
        }
    })
}

fn install(served_certificate: Vec<u8>) -> Result<(), String> {
    let cert = SecCertificate::from_der(&served_certificate).map_err(|e| e.to_string())?;
    // Preserve any existing policy on this exact certificate, including an
    // explicit denial or a restriction to a particular app or use.
    for domain in [Domain::User, Domain::Admin] {
        match TrustSettings::new(domain).tls_trust_settings_for_certificate(&cert) {
            Ok(_) => return Ok(()),
            Err(err) if err.code() == errSecItemNotFound || err.code() == errSecNoTrustSettings => {
            }
            Err(err) => return Err(err.to_string()),
        }
    }
    let home = env::var_os("HOME").ok_or("Cannot locate the login keychain")?;
    let keychain =
        SecKeychain::open(PathBuf::from(home).join("Library/Keychains/login.keychain-db"))
            .map_err(|err| err.to_string())?;
    request_after_import(cert.add_to_keychain(Some(keychain)), || {
        // SecTrustSettingsSetTrustSettings performs the interactive macOS
        // authorization. The worker owns the call, so no helper survives quit.
        eprintln!("Requesting macOS authorization for local HTTPS certificate trust.");
        TrustSettings::new(Domain::Admin).set_trust_settings_always(&cert)?;
        eprintln!("macOS authorized the local HTTPS certificate.");
        Ok(())
    })
    .map_err(|err| err.to_string())
}

fn request_after_import(
    import: SecurityResult<()>,
    request: impl FnOnce() -> SecurityResult<()>,
) -> SecurityResult<()> {
    match import {
        Ok(()) => request(),
        // An earlier import may have been followed by Cancel. Keep that choice
        // on future launches; the user can change this certificate in Keychain Access.
        Err(err) if err.code() == errSecDuplicateItem => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use security_framework::base::Error;
    use std::cell::Cell;

    #[test]
    fn asks_for_admin_consent_once_after_a_new_import_and_propagates_a_decline() {
        let requests = Cell::new(0);
        let denied = Error::from_code(security_framework_sys::base::errSecAuthFailed);
        let result = request_after_import(Ok(()), || {
            requests.set(requests.get() + 1);
            Err(denied)
        });
        assert_eq!(requests.get(), 1);
        assert_eq!(result.unwrap_err().code(), denied.code());
        let result = request_after_import(Err(Error::from_code(errSecDuplicateItem)), || {
            panic!("a previously imported certificate must not trigger repeated authorization")
        });
        assert!(result.is_ok());
        let result = request_after_import(Err(denied), || panic!("the import failed"));
        assert_eq!(result.unwrap_err().code(), denied.code());
    }
}
