//! The current-user certificate dialog belongs to this wallet process. Attach
//! certutil to a private kill-on-close job during creation so even a wallet
//! crash cannot leave a consent dialog from an earlier session on the desktop.
use std::{
    ffi::OsString,
    io,
    mem::{size_of, zeroed},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0},
    System::{
        JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        SystemInformation::GetSystemDirectoryW,
        Threading::{
            CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
            InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
            EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST,
            PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTUPINFOEXW,
        },
    },
};

struct ProcessAttributes(Vec<usize>);

impl ProcessAttributes {
    fn new() -> io::Result<Self> {
        let mut bytes = 0;
        // Windows first reports the required size, with an expected failure.
        unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes) };
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        // Use pointer-aligned storage and delete only a successfully initialized list.
        if unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), 1, 0, &mut bytes)
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(storage))
    }

    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }
}

impl Drop for ProcessAttributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr()) };
    }
}

pub(super) fn request(cert_der: &Path) -> io::Result<u32> {
    let mut system_directory = vec![0u16; 32768];
    let len = unsafe {
        GetSystemDirectoryW(system_directory.as_mut_ptr(), system_directory.len() as u32)
    } as usize;
    if len == 0 {
        return Err(io::Error::last_os_error());
    }
    if len >= system_directory.len() {
        return Err(io::Error::other(
            "Windows system directory exceeds the maximum path length",
        ));
    }
    let executable =
        PathBuf::from(OsString::from_wide(&system_directory[..len])).join("certutil.exe");
    // The certificate is an application-generated file, never a command or shell argument list.
    if cert_der
        .as_os_str()
        .encode_wide()
        .any(|unit| unit == 0 || unit == u16::from(b'"'))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid certificate path",
        ));
    }
    let application: Vec<_> = executable.as_os_str().encode_wide().chain([0]).collect();
    let mut command = OsString::from("\"");
    command.push(&executable);
    command.push("\" -user -addstore -f Root \"");
    command.push(cert_der);
    command.push("\"");
    let mut command: Vec<_> = command.encode_wide().chain([0]).collect();

    // This unnamed job's handle is private and cannot be inherited by the child.
    let raw_job = unsafe { CreateJobObjectW(null(), null()) };
    if raw_job == 0 {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw_job as _) };
    let job_handle = job.as_raw_handle() as HANDLE;
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if unsafe {
        SetInformationJobObject(
            job_handle,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }

    let mut attributes = ProcessAttributes::new()?;
    if unsafe {
        UpdateProcThreadAttribute(
            attributes.ptr(),
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            (&job_handle as *const HANDLE).cast(),
            size_of::<HANDLE>(),
            null_mut(),
            null(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.lpAttributeList = attributes.ptr();
    let mut child: PROCESS_INFORMATION = unsafe { zeroed() };
    // Both the attribute storage and its job handle remain valid through this call.
    if unsafe {
        CreateProcessW(
            application.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT,
            null(),
            null(),
            &startup.StartupInfo,
            &mut child,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let process = unsafe { OwnedHandle::from_raw_handle(child.hProcess as _) };
    drop(unsafe { OwnedHandle::from_raw_handle(child.hThread as _) });
    let process_handle = process.as_raw_handle() as HANDLE;
    // This wait is on the trust worker only. Closing the wallet closes its sole job handle.
    if unsafe { WaitForSingleObject(process_handle, INFINITE) } != WAIT_OBJECT_0 {
        return Err(io::Error::last_os_error());
    }
    let mut exit_code = 0;
    if unsafe { GetExitCodeProcess(process_handle, &mut exit_code) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(exit_code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_der_paths_cannot_add_certutil_arguments() {
        for path in ["a\" -enterprise \"b.der", "a\0b.der"] {
            assert_eq!(
                request(Path::new(path)).unwrap_err().kind(),
                io::ErrorKind::InvalidInput
            );
        }
    }
}
