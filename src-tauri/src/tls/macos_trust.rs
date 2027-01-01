//! Explicitly connect browser apps using this user's localhost SSL trust.
use super::request_platform_trust;
use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    dictionary::CFDictionary,
    number::CFNumber,
    string::CFString,
};
use security_framework::{
    base::{Error, Result as SecurityResult},
    certificate::SecCertificate,
    os::macos::keychain::SecKeychain,
    policy::SecPolicy,
    secure_transport::SslProtocolSide,
    trust_settings::Domain,
};
use security_framework_sys::{
    base::{errSecDuplicateItem, errSecItemNotFound, errSecNoTrustSettings, errSecSuccess},
    trust_settings::{
        kSecTrustSettingsResultTrustRoot, SecTrustSettingsCopyTrustSettings,
        SecTrustSettingsSetTrustSettings,
    },
};
use std::{env, path::PathBuf};

use std::sync::Mutex;
use tauri::{menu::MenuItemBuilder, AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

const ACTION_ID: &str = "connect-browser-apps";
const LABEL: &str = "Connect browser apps securely…";

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
enum Request {
    #[default]
    Idle,
    Confirming,
    AwaitingMac,
    QuitQueued,
    Exiting,
}

struct Setup {
    certificate: Vec<u8>,
    request: Mutex<Request>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Quit {
    Now,
    Explain,
    Wait,
}

impl Request {
    fn offer(&mut self) -> bool {
        if *self != Self::Idle {
            return false;
        }
        *self = Self::Confirming;
        true
    }

    fn confirm(&mut self, confirmed: bool) -> bool {
        if *self != Self::Confirming {
            return false;
        }
        *self = if confirmed {
            Self::AwaitingMac
        } else {
            Self::Idle
        };
        confirmed
    }

    fn quit(&mut self) -> Quit {
        match self {
            Self::Idle | Self::Confirming | Self::Exiting => {
                *self = Self::Exiting;
                Quit::Now
            }
            Self::AwaitingMac => {
                *self = Self::QuitQueued;
                Quit::Explain
            }
            Self::QuitQueued => Quit::Wait,
        }
    }

    fn finish(&mut self) -> bool {
        match self {
            Self::QuitQueued => {
                *self = Self::Exiting;
                true
            }
            Self::AwaitingMac => {
                *self = Self::Idle;
                false
            }
            _ => false,
        }
    }
}

pub(super) fn register(app: &AppHandle, certificate: Vec<u8>) -> Result<(), String> {
    super::macos_quit::install(app).map_err(str::to_owned)?;
    app.manage(Setup {
        certificate,
        request: Mutex::new(Request::Idle),
    });
    let menu = app.menu().ok_or("Missing macOS application menu")?;
    let items = menu.items().map_err(|error| error.to_string())?;
    let application = items
        .first()
        .and_then(|item| item.as_submenu())
        .ok_or("Missing macOS application submenu")?;
    let action = MenuItemBuilder::with_id(ACTION_ID, LABEL)
        .build(app)
        .map_err(|error| error.to_string())?;
    application
        .insert(&action, 1)
        .map_err(|error| error.to_string())?;
    app.on_menu_event(|app, event| {
        if event.id() == ACTION_ID {
            offer(app);
        }
    });
    Ok(())
}

fn offer(app: &AppHandle) {
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_NAME) else {
        return;
    };
    let setup = app.state::<Setup>();
    if !setup
        .request
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .offer()
    {
        return;
    }
    let _ = window.unminimize();
    let _ = window.show();
    let app = app.clone();
    app.dialog().message("Some browser apps use HTTPS to reach this wallet on your Mac. Continue to let macOS trust this wallet’s local connection for your user account. Existing certificate restrictions will be kept.")
        .parent(&window)
        .title("Connect browser apps securely")
        .buttons(MessageDialogButtons::OkCancelCustom("Continue".into(), "Not now".into()))
        .show(move |confirmed| {
            let setup = app.state::<Setup>();
            if !setup.request.lock().unwrap_or_else(|e| e.into_inner()).confirm(confirmed) { return }
            let certificate = setup.certificate.clone();
            let worker_app = app.clone();
            if request_platform_trust(move || {
                let result = install(&certificate);
                finished(&worker_app, result);
            }).is_err() {
                finished(&app, Err("Could not start the macOS request".into()));
            }
        });
}

pub(crate) fn defer_quit(app: &AppHandle) -> bool {
    let Some(setup) = app.try_state::<Setup>() else {
        return false;
    };
    let decision = setup
        .request
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .quit();
    if decision == Quit::Explain {
        eprintln!("Waiting for the macOS certificate decision before quitting.");
        if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_NAME) {
            let _ = window.unminimize();
            let _ = window.show();
            app.dialog()
                .message("Finish or cancel the macOS authorization. The wallet will quit when you’re done.")
                .parent(&window)
                .title("Quitting Peacock Wallet")
                .show(|_| {});
        }
    }
    decision != Quit::Now
}

fn finished(app: &AppHandle, result: Result<&'static str, String>) {
    let message = result.unwrap_or_else(|err| {
        eprintln!("macOS did not enable user trust for local HTTPS: {err}");
        "Secure browser access was not enabled. You can keep using the wallet and try again from its menu."
    });
    let main_app = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        let quit = main_app
            .state::<Setup>()
            .request
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .finish();
        if quit {
            main_app.exit(0);
        } else if let Some(window) = main_app.get_webview_window(crate::MAIN_WINDOW_NAME) {
            main_app
                .dialog()
                .message(message)
                .parent(&window)
                .title("Secure browser access")
                .show(|_| {});
        }
    }) {
        eprintln!("Could not finish the local HTTPS request: {error}");
    }
}

fn install(served_certificate: &[u8]) -> Result<&'static str, String> {
    let cert = SecCertificate::from_der(served_certificate).map_err(|e| e.to_string())?;
    if !may_add_user_tls_trust(&cert).map_err(|err| err.to_string())? {
        return Ok("This certificate already has a macOS trust setting. You can review it in Keychain Access.");
    }
    let home = env::var_os("HOME").ok_or("Cannot locate the login keychain")?;
    let keychain =
        SecKeychain::open(PathBuf::from(home).join("Library/Keychains/login.keychain-db"))
            .map_err(|err| err.to_string())?;
    let mut preserved = false;
    request_after_import(cert.add_to_keychain(Some(keychain)), || {
        // Never replace a policy which appeared while import awaited consent.
        if !may_add_user_tls_trust(&cert)? {
            preserved = true;
            return Ok(());
        }
        let settings = localhost_tls_settings();
        let status = unsafe {
            SecTrustSettingsSetTrustSettings(
                cert.as_concrete_TypeRef(),
                Domain::User.into(),
                settings.as_CFTypeRef(),
            )
        };
        if status != errSecSuccess {
            return Err(Error::from_code(status));
        }
        eprintln!("macOS enabled this user's local HTTPS certificate.");
        Ok(())
    })
    .map_err(|err| err.to_string())?;
    if preserved {
        return Ok("This certificate already has a macOS trust setting. You can review it in Keychain Access.");
    }
    Ok("Secure browser access is enabled for your user account. Reopen your browser if it still cannot connect.")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExistingPolicy {
    Missing,
    UnrestrictedRoot,
    Constrained,
}

fn classify_policy(status: i32, entries: usize) -> SecurityResult<ExistingPolicy> {
    match status {
        status if status == errSecSuccess && entries == 0 => Ok(ExistingPolicy::UnrestrictedRoot),
        status if status == errSecSuccess => Ok(ExistingPolicy::Constrained),
        status if status == errSecItemNotFound || status == errSecNoTrustSettings => {
            Ok(ExistingPolicy::Missing)
        }
        _ => Err(Error::from_code(status)),
    }
}

fn certificate_policy(cert: &SecCertificate, domain: Domain) -> SecurityResult<ExistingPolicy> {
    let mut settings = std::ptr::null();
    let status = unsafe {
        SecTrustSettingsCopyTrustSettings(cert.as_concrete_TypeRef(), domain.into(), &mut settings)
    };
    if status != errSecSuccess {
        return classify_policy(status, 0);
    }
    if settings.is_null() {
        return Err(Error::from_code(security_framework_sys::base::errSecParam));
    }
    let settings = unsafe { CFArray::<CFDictionary>::wrap_under_create_rule(settings) };
    classify_policy(status, settings.len() as usize)
}

fn may_add_policy(user: ExistingPolicy, admin: ExistingPolicy) -> bool {
    // Preserve every per-user setting and every nonempty Admin dictionary:
    // denial, application, policy, hostname, key-use and other restrictions.
    // An empty Admin array is the old wallet's unrestricted root setting. It
    // can be invisible to Chromium when its cert is only in the login keychain.
    user == ExistingPolicy::Missing && admin != ExistingPolicy::Constrained
}

fn may_add_user_tls_trust(cert: &SecCertificate) -> SecurityResult<bool> {
    Ok(may_add_policy(
        certificate_policy(cert, Domain::User)?,
        certificate_policy(cert, Domain::Admin)?,
    ))
}

fn localhost_tls_settings() -> CFDictionary<CFString, CFType> {
    let policy = SecPolicy::create_ssl(SslProtocolSide::SERVER, None);
    CFDictionary::from_CFType_pairs(&[
        (
            CFString::from_static_string("kSecTrustSettingsPolicy"),
            policy.as_CFType(),
        ),
        (
            CFString::from_static_string("kSecTrustSettingsResult"),
            CFNumber::from(kSecTrustSettingsResultTrustRoot as i32).as_CFType(),
        ),
    ])
}

fn request_after_import(
    import: SecurityResult<()>,
    request: impl FnOnce() -> SecurityResult<()>,
) -> SecurityResult<()> {
    match import {
        Ok(()) => request(),
        // A new, explicit request can retry a previously canceled setup. A
        // recorded trust policy was already preserved above.
        Err(err) if err.code() == errSecDuplicateItem => request(),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn normal_launch_and_declined_wallet_offer_do_not_request_macos_authorization() {
        assert_eq!(Request::default().quit(), Quit::Now);
        let mut request = Request::default();
        assert!(request.offer());
        assert!(!request.offer());
        assert!(!request.confirm(false));
        assert_eq!(request, Request::Idle);
        assert!(!request.confirm(true));
        assert!(request.offer());
        assert_eq!(request.quit(), Quit::Now);
        assert!(
            !request.confirm(true),
            "a late Continue after Quit must not start an OS prompt"
        );
    }

    #[test]
    fn approval_or_cancellation_finishes_one_queued_quit_and_allows_deliberate_retry() {
        let mut request = Request::default();
        assert!(request.offer());
        assert!(request.confirm(true));
        assert!(!request.offer());
        assert_eq!(request.quit(), Quit::Explain);
        assert_eq!(request.quit(), Quit::Wait);
        assert!(request.finish());
        assert!(!request.finish());
        assert_eq!(request.quit(), Quit::Now);
        assert!(
            !request.offer(),
            "the queued quit must be honored exactly once"
        );
        let mut another_session = Request::default();
        assert!(another_session.offer());
        assert!(another_session.confirm(true));
        assert!(!another_session.finish());
        assert!(another_session.offer());
    }

    #[test]
    fn preserves_existing_trust_restrictions_and_explicit_denials() {
        use ExistingPolicy::*;
        for user in [UnrestrictedRoot, Constrained] {
            for admin in [Missing, UnrestrictedRoot, Constrained] {
                assert!(!may_add_policy(user, admin));
            }
        }
        assert!(!may_add_policy(Missing, Constrained));
        assert!(may_add_policy(Missing, Missing));
        assert!(may_add_policy(Missing, UnrestrictedRoot));
        assert_eq!(classify_policy(errSecSuccess, 0).unwrap(), UnrestrictedRoot);
        assert_eq!(classify_policy(errSecSuccess, 1).unwrap(), Constrained);
        for missing in [errSecItemNotFound, errSecNoTrustSettings] {
            assert_eq!(classify_policy(missing, 0).unwrap(), Missing);
        }
        let inaccessible = Error::from_code(security_framework_sys::base::errSecAuthFailed);
        assert_eq!(
            classify_policy(inaccessible.code(), 0).unwrap_err().code(),
            inaccessible.code()
        );
    }

    #[test]
    fn setup_uses_ssl_only_without_unsupported_hostname_or_application_bypass() {
        let settings = localhost_tls_settings();
        assert_eq!(settings.len(), 2);
        // Chromium ignores certificates whose trust dictionary includes a
        // PolicyString. The served leaf still verifies its localhost SAN.
        assert!(settings
            .find(CFString::from_static_string(
                "kSecTrustSettingsPolicyString"
            ))
            .is_none());
        let result = settings
            .find(CFString::from_static_string("kSecTrustSettingsResult"))
            .unwrap();
        assert_eq!(
            result.downcast::<CFNumber>().unwrap().to_i64(),
            Some(kSecTrustSettingsResultTrustRoot as i64)
        );
        let policy = settings
            .find(CFString::from_static_string("kSecTrustSettingsPolicy"))
            .unwrap();
        assert_eq!(
            unsafe { core_foundation::base::CFGetTypeID(policy.as_CFTypeRef()) },
            SecPolicy::type_id()
        );
    }

    #[test]
    fn asks_for_user_consent_once_after_a_new_import_and_propagates_a_decline() {
        let requests = Cell::new(0);
        let denied = Error::from_code(security_framework_sys::base::errSecAuthFailed);
        let result = request_after_import(Ok(()), || {
            requests.set(requests.get() + 1);
            Err(denied)
        });
        assert_eq!(requests.get(), 1);
        assert_eq!(result.unwrap_err().code(), denied.code());
        let result = request_after_import(Err(Error::from_code(errSecDuplicateItem)), || {
            requests.set(requests.get() + 1);
            Ok(())
        });
        assert!(result.is_ok());
        assert_eq!(requests.get(), 2);
        let result = request_after_import(Err(denied), || panic!("the import failed"));
        assert_eq!(result.unwrap_err().code(), denied.code());
    }
}
