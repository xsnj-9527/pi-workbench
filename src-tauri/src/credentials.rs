//! 只存到当前 Windows 用户的凭据管理器，不往任务文件写密钥。
use std::{ffi::c_void, ptr::{null_mut, NonNull}, slice};

#[repr(C)]
struct Credential {
    flags: u32,
    kind: u32,
    target: *mut u16,
    comment: *mut u16,
    last_written: [u32; 2],
    size: u32,
    blob: *mut u8,
    persist: u32,
    attribute_count: u32,
    attributes: *mut c_void,
    alias: *mut u16,
    username: *mut u16,
}

#[link(name = "Advapi32")]
extern "system" {
    fn CredReadW(target: *const u16, kind: u32, flags: u32, out: *mut *mut Credential) -> i32;
    fn CredWriteW(value: *const Credential, flags: u32) -> i32;
    fn CredDeleteW(target: *const u16, kind: u32, flags: u32) -> i32;
    fn CredFree(value: *mut c_void);
}

fn wide(x: &str) -> Vec<u16> {
    x.encode_utf16().chain([0]).collect()
}

pub fn target(scope: &str, id: &str) -> Option<String> {
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("PiWorkbench/{scope}/{id}"))
}

struct CredentialPtr(NonNull<Credential>);
impl Drop for CredentialPtr {
    fn drop(&mut self) {
        unsafe { CredFree(self.0.as_ptr().cast()) }
    }
}

pub fn read(name: &str) -> Option<String> {
    let key = wide(name);
    let mut out = null_mut();
    if unsafe { CredReadW(key.as_ptr(), 1, 0, &mut out) } == 0 {
        return None;
    }
    let ptr = CredentialPtr(NonNull::new(out)?);
    let c = unsafe { ptr.0.as_ref() };
    if c.blob.is_null() || !(1..=2400).contains(&c.size) {
        return None;
    }
    String::from_utf8(unsafe { slice::from_raw_parts(c.blob, c.size as usize) }.to_vec()).ok()
}

pub fn save(name: &str, secret: &str) -> bool {
    let mut key = wide(name);
    let mut user = wide("Pi Workbench");
    if secret.is_empty() || secret.len() > 2400 {
        return false;
    }
    // CRED_TYPE_GENERIC=1, CRED_PERSIST_LOCAL_MACHINE=2；不随账户漫游。
    let c = Credential {
        flags: 0, kind: 1, target: key.as_mut_ptr(), comment: null_mut(),
        last_written: [0; 2], size: secret.len() as u32, blob: secret.as_ptr() as *mut u8,
        persist: 2, attribute_count: 0, attributes: null_mut(), alias: null_mut(),
        username: user.as_mut_ptr(),
    };
    unsafe { CredWriteW(&c, 0) != 0 }
}

pub fn forget(name: &str) -> bool {
    let key = wide(name);
    (unsafe { CredDeleteW(key.as_ptr(), 1, 0) != 0 }) || read(name).is_none()
}
