//! Ordinary Dock, keyboard and application-menu quits go through AppKit.
//! Tao's application delegate currently handles willTerminate, not shouldTerminate.
use objc::{
    runtime::{class_addMethod, Class, Imp, Object, Sel, NO},
    Message,
};
use std::sync::OnceLock;
use tauri::AppHandle;

static WALLET: OnceLock<AppHandle> = OnceLock::new();

extern "C" fn should_terminate(_: &Object, _: Sel, _: *mut Object) -> usize {
    // NSApplicationTerminateReply: NSTerminateCancel = 0, NSTerminateNow = 1.
    usize::from(!WALLET.get().is_some_and(super::macos_trust::defer_quit))
}

pub(super) fn install(wallet: &AppHandle) -> Result<(), &'static str> {
    // Called from Tauri setup on the AppKit main thread. Add only the optional
    // public delegate method on this wallet's real delegate. Never replace an
    // existing termination policy if a future runtime provides one.
    unsafe {
        let app_class = Class::get("NSApplication").ok_or("No AppKit application")?;
        let app: *mut Object = app_class
            .send_message(Sel::register("sharedApplication"), ())
            .map_err(|_| "Could not access the AppKit application")?;
        let delegate: *mut Object = app
            .as_ref()
            .ok_or("No AppKit application")?
            .send_message(Sel::register("delegate"), ())
            .map_err(|_| "Could not access the application delegate")?;
        let delegate = delegate.as_ref().ok_or("No application delegate")?;
        let class = delegate.class();
        let selector = Sel::register("applicationShouldTerminate:");
        if class.instance_method(selector).is_some() {
            return Err("The application delegate already controls Quit");
        }
        WALLET
            .set(wallet.clone())
            .map_err(|_| "Already configured")?;
        let imp: Imp = std::mem::transmute::<extern "C" fn(&Object, Sel, *mut Object) -> usize, Imp>(
            should_terminate,
        );
        // All supported macOS architectures are 64-bit. NSUInteger return,
        // implicit receiver and selector, followed by the NSApplication argument.
        if class_addMethod(
            class as *const _ as *mut Class,
            selector,
            imp,
            c"Q@:@".as_ptr(),
        ) == NO
        {
            return Err("Could not install the application Quit handler");
        }
    }
    Ok(())
}
