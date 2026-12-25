//! Native macOS Keychain bridge for the 32-byte Vault Master Key (VMK).
//!
//! Stores the 64-byte lowercase hex VMK under service `"com.peartube.vault.vmk.v1"` using
//! `Security.framework`'s `SecAccessControlCreateWithFlags` (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`,
//! `kSecAccessControlBiometryAny | kSecAccessControlOr | kSecAccessControlDevicePasscode`) in the
//! Data Protection Keychain. When running as an unsigned debug binary that lacks a
//! `keychain-access-groups` entitlement (`errSecMissingEntitlement`), transparently falls back to the
//! standard macOS Login Keychain so local `cargo run` development keeps working.
//!
//! Temporary key material is explicitly zeroized with `write_volatile` + `compiler_fence`.

use std::sync::atomic::{Ordering, compiler_fence};

use crate::worker::{AccountStorage, VaultStatus};

pub const SERVICE: &str = "com.peartube.vault.vmk.v1";

/// Explicitly overwrites a byte slice with zeroes using volatile writes and a compiler fence
/// so the optimizer cannot elide the wipe.
pub fn zeroize_bytes(buf: &mut [u8]) {
    for byte in buf.iter_mut() {
        // SAFETY: `byte` is a valid, aligned, uniquely borrowed mutable reference.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    compiler_fence(Ordering::SeqCst);
}

/// Explicitly zeroes a `String`'s backing buffer and clears its length.
pub fn zeroize_string(s: &mut String) {
    // SAFETY: Overwriting every byte with 0x00 keeps the buffer valid UTF-8, and `clear()`
    // resets the length to 0 immediately afterward.
    unsafe {
        zeroize_bytes(s.as_bytes_mut());
    }
    s.clear();
}

/// The end of a Touch ID / macOS password prompt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OwnerCheck {
    Passed,
    Cancelled,
    /// This Mac has no password set.
    NoLock,
    Failed,
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CStr, CString, c_char, c_int, c_void};
    use std::ptr;

    use super::{OwnerCheck, SERVICE, zeroize_bytes};

    unsafe extern "C" {
        fn pt_authenticate_device_owner(
            reason_utf8: *const c_char,
            err_buf: *mut c_char,
            err_cap: usize,
        ) -> c_int;
        fn pt_bind_pip_window_to_app();
        fn pt_unbind_pip_windows();
        fn pt_configure_pip_window(bound_to_app: c_int, defer_for_fullscreen: c_int);
        fn pt_drag_bound_pip_window();
        fn pt_reparent_video_view(to_pip: c_int);
        fn pt_set_video_view_in_app_mini(active: c_int, corner_radius: f64, hidden: c_int);
        fn pt_downscale_image_bytes(
            in_bytes: *const u8,
            in_len: usize,
            max_px: u32,
            preserve_alpha: c_int,
            out_bytes: *mut *mut u8,
            out_len: *mut usize,
        ) -> c_int;
        fn pt_free_bytes(ptr: *mut u8);
        fn pt_configure_main_window_metal_memory();
        fn pt_is_main_window_occluded() -> c_int;
        fn pt_hide_main_window_from_capture() -> c_int;
        fn pt_return_window_to_capture();
        fn pt_http_get_image_bytes(
            url_utf8: *const c_char,
            max_bytes: usize,
            timeout_secs: f64,
            out_bytes: *mut *mut u8,
            out_len: *mut usize,
        ) -> c_int;
    }

    pub fn bind_pip_window_to_app() {
        // SAFETY: Dispatches safely to the AppKit main thread and only touches our app's NSWindows.
        unsafe { pt_bind_pip_window_to_app() };
    }

    pub fn unbind_pip_windows() {
        // SAFETY: Dispatches safely to the AppKit main thread and detaches our child NSWindows.
        unsafe { pt_unbind_pip_windows() };
    }

    pub fn configure_pip_window(bound_to_app: bool, defer_for_fullscreen: bool) {
        // SAFETY: Configures our own PiP NSWindow style, level, and optional parent attachment on main thread.
        unsafe {
            pt_configure_pip_window(
                c_int::from(bound_to_app),
                c_int::from(defer_for_fullscreen),
            )
        };
    }

    pub fn drag_bound_pip_window() {
        // SAFETY: Runs a native AppKit mouse-tracking loop on the main thread moving our bound child PiP window.
        unsafe { pt_drag_bound_pip_window() };
    }

    pub fn reparent_video_view(to_pip: bool) {
        // SAFETY: Moves our own AVSampleBufferDisplayLayer host NSView between main & PiP NSWindows on main thread.
        unsafe { pt_reparent_video_view(c_int::from(to_pip)) };
    }

    pub fn set_video_view_in_app_mini(active: bool, corner_radius: f64, hidden: bool) {
        // SAFETY: Adjusts z-order and visibility of our own video NSView inside the main NSWindow.
        unsafe {
            pt_set_video_view_in_app_mini(
                c_int::from(active),
                corner_radius,
                c_int::from(hidden),
            )
        };
    }

    pub fn downscale_image_bytes(bytes: Vec<u8>, max_px: u32, preserve_alpha: bool) -> Vec<u8> {
        if bytes.is_empty() || max_px == 0 {
            return bytes;
        }
        let mut out_ptr: *mut u8 = ptr::null_mut();
        let mut out_len: usize = 0;
        // SAFETY: `bytes` is a valid buffer for the duration of the call; `pt_downscale_image_bytes`
        // only reads `bytes` and writes a malloc'd copy to `out_ptr` when returning 1, which we copy
        // and immediately release via `pt_free_bytes`.
        let rc = unsafe {
            pt_downscale_image_bytes(
                bytes.as_ptr(),
                bytes.len(),
                max_px,
                c_int::from(preserve_alpha),
                &mut out_ptr,
                &mut out_len,
            )
        };
        if rc == 1 && !out_ptr.is_null() && out_len > 0 {
            let resized = unsafe { std::slice::from_raw_parts(out_ptr, out_len) }.to_vec();
            unsafe { pt_free_bytes(out_ptr) };
            resized
        } else {
            if !out_ptr.is_null() {
                unsafe { pt_free_bytes(out_ptr) };
            }
            bytes
        }
    }

    pub fn configure_main_window_metal_memory() {
        // SAFETY: Dispatches to AppKit main queue and sets `maximumDrawableCount = 2` on our window's CAMetalLayer.
        unsafe { pt_configure_main_window_metal_memory() };
    }

    pub fn is_main_window_occluded() -> bool {
        // SAFETY: Safely queries NSWindow visibility/occlusion state on the main thread.
        unsafe { pt_is_main_window_occluded() != 0 }
    }

    /// Takes the main window out of screen capture. False when it is not the key window, or off the main thread.
    pub fn hide_main_window_from_capture() -> bool {
        // SAFETY: The shim touches AppKit only on the main thread.
        unsafe { pt_hide_main_window_from_capture() != 0 }
    }

    /// Gives the window the sharing type it had before `hide_main_window_from_capture`.
    pub fn return_window_to_capture() {
        // SAFETY: The shim touches AppKit only on the main thread.
        unsafe { pt_return_window_to_capture() };
    }

    pub fn http_get_image_bytes(url: &str, max_bytes: usize, timeout_secs: f64) -> Result<Vec<u8>, String> {
        let c_url = CString::new(url).map_err(|_| "Invalid URL".to_string())?;
        let mut out_ptr: *mut u8 = ptr::null_mut();
        let mut out_len: usize = 0;
        // SAFETY: `c_url` is a valid NUL-terminated string; on rc == 0 `out_ptr` holds `out_len`
        // malloc'd bytes which we copy and free via `pt_free_bytes`.
        let rc = unsafe {
            pt_http_get_image_bytes(
                c_url.as_ptr(),
                max_bytes,
                timeout_secs,
                &mut out_ptr,
                &mut out_len,
            )
        };
        if rc == 0 && !out_ptr.is_null() && out_len > 0 {
            let bytes = unsafe { std::slice::from_raw_parts(out_ptr, out_len) }.to_vec();
            unsafe { pt_free_bytes(out_ptr) };
            Ok(bytes)
        } else {
            if !out_ptr.is_null() {
                unsafe { pt_free_bytes(out_ptr) };
            }
            if rc >= 400 {
                Err(format!("HTTP {rc}"))
            } else {
                Err("Image HTTP request failed".to_string())
            }
        }
    }

    /// Asks the owner of this Mac to confirm `prompt`. Blocks until the prompt closes.
    pub fn check_device_owner(prompt: &CStr) -> OwnerCheck {
        // SAFETY: `prompt` is NUL-terminated and outlives the call; the shim skips a null error buffer.
        owner_check(unsafe { pt_authenticate_device_owner(prompt.as_ptr(), ptr::null_mut(), 0) })
    }

    pub(super) fn owner_check(result: c_int) -> OwnerCheck {
        match result {
            0 => OwnerCheck::Passed,
            1 => OwnerCheck::Cancelled,
            2 => OwnerCheck::NoLock,
            _ => OwnerCheck::Failed,
        }
    }

    pub fn authenticate_device_owner(prompt: &str) -> Result<(), String> {
        let c_prompt = CString::new(prompt)
            .unwrap_or_else(|_| CString::new("Unlock your PearTube vault").expect("static string"));
        let mut err_buf = [0 as c_char; 512];
        let rc = unsafe {
            pt_authenticate_device_owner(c_prompt.as_ptr(), err_buf.as_mut_ptr(), err_buf.len())
        };
        if rc == 0 {
            return Ok(());
        }
        let msg = unsafe { CStr::from_ptr(err_buf.as_ptr()) }
            .to_string_lossy()
            .trim()
            .to_string();
        if rc == 1 {
            Err(if msg.is_empty() {
                "Touch ID or macOS password unlock was cancelled.".to_string()
            } else {
                msg
            })
        } else {
            Err(if msg.is_empty() {
                "Touch ID or macOS password authentication failed.".to_string()
            } else {
                msg
            })
        }
    }

    const ACCOUNT: &str = "vmk";
    const LABEL: &str = "PearTube Recovery Vault";

    type CFTypeRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFDataRef = *const c_void;
    type CFMutableDictionaryRef = *mut c_void;
    type CFIndex = isize;
    type OSStatus = i32;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    // SecAccessControlCreateFlags from macOS Security.framework/Headers/SecAccessControl.h
    const K_SEC_ACCESS_CONTROL_BIOMETRY_ANY: usize = 1 << 1;
    const K_SEC_ACCESS_CONTROL_DEVICE_PASSCODE: usize = 1 << 4;
    const K_SEC_ACCESS_CONTROL_OR: usize = 1 << 14;

    // OSStatus codes from macOS Security.framework/Headers/SecBase.h
    const ERR_SEC_SUCCESS: OSStatus = 0;
    const ERR_SEC_PARAM: OSStatus = -50;
    const ERR_SEC_USER_CANCELED: OSStatus = -128;
    const ERR_SEC_AUTH_FAILED: OSStatus = -25293;
    const ERR_SEC_ITEM_NOT_FOUND: OSStatus = -25300;
    const ERR_SEC_INTERACTION_NOT_ALLOWED: OSStatus = -25308;
    const ERR_SEC_MISSING_ENTITLEMENT: OSStatus = -34018;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFAllocatorDefault: CFAllocatorRef;
        static kCFBooleanTrue: CFTypeRef;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;

        fn CFRelease(cf: CFTypeRef);
        fn CFStringCreateWithBytes(
            alloc: CFAllocatorRef,
            bytes: *const u8,
            num_bytes: CFIndex,
            encoding: u32,
            is_external: u8,
        ) -> CFStringRef;
        fn CFDataCreate(alloc: CFAllocatorRef, bytes: *const u8, length: CFIndex) -> CFDataRef;
        fn CFDataGetLength(the_data: CFDataRef) -> CFIndex;
        fn CFDataGetBytePtr(the_data: CFDataRef) -> *const u8;
        fn CFDictionaryCreateMutable(
            alloc: CFAllocatorRef,
            capacity: CFIndex,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFMutableDictionaryRef;
        fn CFDictionarySetValue(dict: CFMutableDictionaryRef, key: *const c_void, value: *const c_void);
    }

    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        static kSecClass: CFTypeRef;
        static kSecClassGenericPassword: CFTypeRef;
        static kSecAttrService: CFTypeRef;
        static kSecAttrAccount: CFTypeRef;
        static kSecAttrLabel: CFTypeRef;
        static kSecAttrAccessible: CFTypeRef;
        static kSecAttrAccessibleWhenUnlockedThisDeviceOnly: CFTypeRef;
        static kSecAttrAccessControl: CFTypeRef;
        static kSecUseDataProtectionKeychain: CFTypeRef;
        static kSecValueData: CFTypeRef;
        static kSecReturnData: CFTypeRef;
        static kSecReturnAttributes: CFTypeRef;
        static kSecMatchLimit: CFTypeRef;
        static kSecMatchLimitOne: CFTypeRef;
        static kSecUseOperationPrompt: CFTypeRef;
        static kSecUseAuthenticationUI: CFTypeRef;
        static kSecUseAuthenticationUIFail: CFTypeRef;
        static kSecRandomDefault: *const c_void;

        fn SecAccessControlCreateWithFlags(
            allocator: CFAllocatorRef,
            protection: CFTypeRef,
            flags: usize,
            error: *mut CFTypeRef,
        ) -> CFTypeRef;
        fn SecItemAdd(attributes: CFTypeRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemCopyMatching(query: CFTypeRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemDelete(query: CFTypeRef) -> OSStatus;
        fn SecRandomCopyBytes(rnd: *const c_void, count: usize, bytes: *mut u8) -> i32;
    }

    struct CfRef(CFTypeRef);

    impl CfRef {
        fn new(ptr: CFTypeRef) -> Option<Self> {
            if ptr.is_null() { None } else { Some(Self(ptr)) }
        }

        fn as_ptr(&self) -> CFTypeRef {
            self.0
        }
    }

    impl Drop for CfRef {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    struct CfDict(CFMutableDictionaryRef);

    impl CfDict {
        fn new() -> Result<Self, String> {
            let ptr = unsafe {
                CFDictionaryCreateMutable(
                    kCFAllocatorDefault,
                    0,
                    &raw const kCFTypeDictionaryKeyCallBacks,
                    &raw const kCFTypeDictionaryValueCallBacks,
                )
            };
            if ptr.is_null() {
                Err("CoreFoundation failed to allocate CFDictionary".to_string())
            } else {
                Ok(Self(ptr))
            }
        }

        fn set(&mut self, key: CFTypeRef, value: CFTypeRef) {
            unsafe { CFDictionarySetValue(self.0, key, value) };
        }

        fn as_cf(&self) -> CFTypeRef {
            self.0 as CFTypeRef
        }
    }

    impl Drop for CfDict {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0 as CFTypeRef) };
            }
        }
    }

    fn cf_string(text: &str) -> Result<CfRef, String> {
        let ptr = unsafe {
            CFStringCreateWithBytes(
                kCFAllocatorDefault,
                text.as_ptr(),
                text.len() as CFIndex,
                K_CF_STRING_ENCODING_UTF8,
                0,
            )
        };
        CfRef::new(ptr).ok_or_else(|| "CoreFoundation failed to allocate CFString".to_string())
    }

    fn cf_data(bytes: &[u8]) -> Result<CfRef, String> {
        let ptr = unsafe { CFDataCreate(kCFAllocatorDefault, bytes.as_ptr(), bytes.len() as CFIndex) };
        CfRef::new(ptr).ok_or_else(|| "CoreFoundation failed to allocate CFData".to_string())
    }

    fn base_query(data_protection: bool) -> Result<(CfDict, CfRef, CfRef), String> {
        let mut dict = CfDict::new()?;
        let service = cf_string(SERVICE)?;
        let account = cf_string(ACCOUNT)?;
        unsafe {
            dict.set(kSecClass, kSecClassGenericPassword);
            dict.set(kSecAttrService, service.as_ptr());
            dict.set(kSecAttrAccount, account.as_ptr());
            if data_protection {
                dict.set(kSecUseDataProtectionKeychain, kCFBooleanTrue);
            }
        }
        Ok((dict, service, account))
    }

    fn probe_exists(data_protection: bool) -> bool {
        let Ok((mut query, _svc, _acc)) = base_query(data_protection) else {
            return false;
        };
        unsafe {
            query.set(kSecReturnAttributes, kCFBooleanTrue);
            query.set(kSecMatchLimit, kSecMatchLimitOne);
            query.set(kSecUseAuthenticationUI, kSecUseAuthenticationUIFail);
            let mut result: CFTypeRef = ptr::null();
            let status = SecItemCopyMatching(query.as_cf(), &mut result);
            let _owned = CfRef::new(result);
            status == ERR_SEC_SUCCESS || status == ERR_SEC_INTERACTION_NOT_ALLOWED
        }
    }

    fn read_from_keychain(data_protection: bool, prompt: &str) -> Result<Option<Vec<u8>>, OSStatus> {
        let Ok((mut query, _svc, _acc)) = base_query(data_protection) else {
            return Err(ERR_SEC_PARAM);
        };
        let prompt_cf = cf_string(prompt).ok();
        unsafe {
            query.set(kSecReturnData, kCFBooleanTrue);
            query.set(kSecMatchLimit, kSecMatchLimitOne);
            if let Some(p) = &prompt_cf {
                query.set(kSecUseOperationPrompt, p.as_ptr());
            }
            let mut result: CFTypeRef = ptr::null();
            let status = SecItemCopyMatching(query.as_cf(), &mut result);
            let owned = CfRef::new(result);
            if status == ERR_SEC_ITEM_NOT_FOUND {
                return Ok(None);
            }
            if status != ERR_SEC_SUCCESS {
                return Err(status);
            }
            let Some(data_ref) = owned else {
                return Ok(None);
            };
            let len = CFDataGetLength(data_ref.as_ptr());
            if len <= 0 {
                return Ok(None);
            }
            let ptr = CFDataGetBytePtr(data_ref.as_ptr());
            if ptr.is_null() {
                return Ok(None);
            }
            let slice = std::slice::from_raw_parts(ptr, len as usize);
            Ok(Some(slice.to_vec()))
        }
    }

    pub fn generate_vmk_hex() -> Result<String, String> {
        let mut raw = [0u8; 32];
        let rc = unsafe { SecRandomCopyBytes(kSecRandomDefault, raw.len(), raw.as_mut_ptr()) };
        if rc != 0 {
            zeroize_bytes(&mut raw);
            return Err(format!("SecRandomCopyBytes failed ({rc})"));
        }
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(64);
        for &b in &raw {
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
        zeroize_bytes(&mut raw);
        Ok(out)
    }

    pub fn has_stored_key() -> bool {
        probe_exists(true) || probe_exists(false)
    }

    pub fn delete_key() -> Result<(), String> {
        let mut last_err = None;
        for data_protection in [true, false] {
            let (query, _svc, _acc) = base_query(data_protection)?;
            let status = unsafe { SecItemDelete(query.as_cf()) };
            if status != ERR_SEC_SUCCESS
                && status != ERR_SEC_ITEM_NOT_FOUND
                && status != ERR_SEC_MISSING_ENTITLEMENT
                && status != ERR_SEC_PARAM
            {
                last_err = Some(format!("SecItemDelete failed (OSStatus {status})"));
            }
        }
        if let Some(err) = last_err {
            Err(err)
        } else {
            Ok(())
        }
    }

    pub fn save_key(vmk_bytes: &[u8]) -> Result<(), String> {
        if vmk_bytes.is_empty() {
            return Err("Vault master key cannot be empty".to_string());
        }
        let _ = delete_key();

        let label = cf_string(LABEL)?;
        let value = cf_data(vmk_bytes)?;

        // First attempt: Data Protection Keychain gated by Touch ID or macOS device passcode.
        let flags = K_SEC_ACCESS_CONTROL_BIOMETRY_ANY
            | K_SEC_ACCESS_CONTROL_OR
            | K_SEC_ACCESS_CONTROL_DEVICE_PASSCODE;
        let mut cf_err: CFTypeRef = ptr::null();
        let access_ptr = unsafe {
            SecAccessControlCreateWithFlags(
                kCFAllocatorDefault,
                kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                flags,
                &mut cf_err,
            )
        };
        let _owned_err = CfRef::new(cf_err);

        if let Some(access) = CfRef::new(access_ptr) {
            let (mut attrs, _svc, _acc) = base_query(true)?;
            unsafe {
                attrs.set(kSecAttrLabel, label.as_ptr());
                attrs.set(kSecAttrAccessControl, access.as_ptr());
                attrs.set(kSecValueData, value.as_ptr());
                let status = SecItemAdd(attrs.as_cf(), ptr::null_mut());
                if status == ERR_SEC_SUCCESS {
                    return Ok(());
                }
                if status != ERR_SEC_MISSING_ENTITLEMENT && status != ERR_SEC_PARAM {
                    return Err(format!("Could not save vault key to Keychain (OSStatus {status})"));
                }
            }
        }

        // Fallback for ad-hoc / unsigned bundles lacking a `keychain-access-groups` entitlement:
        // verify the macOS owner via LocalAuthentication (Touch ID / macOS login password) right now,
        // then store in the Login Keychain (and gate every future read with LocalAuthentication).
        authenticate_device_owner("Enable Touch ID / macOS password lock for your PearTube vault")?;
        let (mut fallback, _svc, _acc) = base_query(false)?;
        unsafe {
            fallback.set(kSecAttrLabel, label.as_ptr());
            fallback.set(kSecAttrAccessible, kSecAttrAccessibleWhenUnlockedThisDeviceOnly);
            fallback.set(kSecValueData, value.as_ptr());
            let status = SecItemAdd(fallback.as_cf(), ptr::null_mut());
            if status == ERR_SEC_SUCCESS {
                Ok(())
            } else {
                Err(format!("Could not save vault key to Login Keychain (OSStatus {status})"))
            }
        }
    }

    pub fn load_key(prompt: &str) -> Result<Vec<u8>, String> {
        match read_from_keychain(true, prompt) {
            Ok(Some(bytes)) => return Ok(bytes),
            Ok(None) => {}
            Err(ERR_SEC_USER_CANCELED | ERR_SEC_AUTH_FAILED) => {
                return Err("Touch ID or macOS password unlock was cancelled.".to_string());
            }
            Err(ERR_SEC_MISSING_ENTITLEMENT | ERR_SEC_PARAM) => {}
            Err(status) => {
                return Err(format!("Could not read vault key from Keychain (OSStatus {status})"));
            }
        }

        // Always require native Touch ID / macOS login password verification via LocalAuthentication
        // before reading the VMK from the Login Keychain fallback.
        authenticate_device_owner(prompt)?;
        match read_from_keychain(false, prompt) {
            Ok(Some(bytes)) => Ok(bytes),
            Ok(None) => Err("No vault key is stored in the macOS Keychain.".to_string()),
            Err(ERR_SEC_USER_CANCELED | ERR_SEC_AUTH_FAILED) => {
                Err("Keychain unlock was cancelled.".to_string())
            }
            Err(status) => Err(format!("Could not read vault key from Login Keychain (OSStatus {status})")),
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos::{
    bind_pip_window_to_app, check_device_owner, configure_main_window_metal_memory, configure_pip_window, delete_key,
    downscale_image_bytes, drag_bound_pip_window, generate_vmk_hex, has_stored_key,
    hide_main_window_from_capture, http_get_image_bytes, is_main_window_occluded, load_key,
    reparent_video_view, return_window_to_capture, save_key, set_video_view_in_app_mini, unbind_pip_windows,
};

#[cfg(not(target_os = "macos"))]
pub fn check_device_owner(_prompt: &std::ffi::CStr) -> OwnerCheck {
    OwnerCheck::Failed
}

#[cfg(not(target_os = "macos"))]
pub fn hide_main_window_from_capture() -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn return_window_to_capture() {}

#[cfg(not(target_os = "macos"))]
pub fn configure_main_window_metal_memory() {}

#[cfg(not(target_os = "macos"))]
pub fn is_main_window_occluded() -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn http_get_image_bytes(_url: &str, _max_bytes: usize, _timeout_secs: f64) -> Result<Vec<u8>, String> {
    Err("Native NSURLSession unavailable".to_string())
}

#[cfg(not(target_os = "macos"))]
pub fn downscale_image_bytes(bytes: Vec<u8>, _max_px: u32, _preserve_alpha: bool) -> Vec<u8> {
    bytes
}

#[cfg(not(target_os = "macos"))]
pub fn bind_pip_window_to_app() {}

#[cfg(not(target_os = "macos"))]
pub fn unbind_pip_windows() {}

#[cfg(not(target_os = "macos"))]
pub fn configure_pip_window(_bound_to_app: bool, _defer_for_fullscreen: bool) {}

#[cfg(not(target_os = "macos"))]
pub fn drag_bound_pip_window() {}

#[cfg(not(target_os = "macos"))]
pub fn reparent_video_view(_to_pip: bool) {}

#[cfg(not(target_os = "macos"))]
pub fn set_video_view_in_app_mini(_active: bool, _corner_radius: f64, _hidden: bool) {}

#[cfg(not(target_os = "macos"))]
pub fn generate_vmk_hex() -> Result<String, String> {
    Err("Native Keychain vault is only supported on macOS.".to_string())
}

#[cfg(not(target_os = "macos"))]
pub fn has_stored_key() -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn save_key(_vmk_bytes: &[u8]) -> Result<(), String> {
    Err("Native Keychain vault is only supported on macOS.".to_string())
}

#[cfg(not(target_os = "macos"))]
pub fn load_key(_prompt: &str) -> Result<Vec<u8>, String> {
    Err("Native Keychain vault is only supported on macOS.".to_string())
}

#[cfg(not(target_os = "macos"))]
pub fn delete_key() -> Result<(), String> {
    Err("Native Keychain vault is only supported on macOS.".to_string())
}

/// Whether it is certain that this Mac has no vault, so that no vault needs the key in the Keychain. Only then may the
/// key be replaced (`save_key` deletes the old one first) or deleted. `status` is the engine's answer, and `on_disk`
/// says whether there is a vault file.
pub fn no_vault_saved(status: &Result<VaultStatus, String>, on_disk: AccountStorage) -> bool {
    status.as_ref().is_ok_and(|status| !status.configured) && on_disk == AccountStorage::Absent
}

#[cfg(test)]
mod vault_key_tests {
    use super::no_vault_saved;
    use crate::worker::{AccountStorage, VaultStatus, vault_storage};

    #[test]
    fn the_vault_key_is_replaced_or_deleted_only_when_there_is_no_vault() {
        let status = |configured| VaultStatus { configured, ..VaultStatus::default() };
        let stopped = || Err("The P2P worker stopped".to_string());
        assert!(no_vault_saved(&Ok(status(false)), AccountStorage::Absent));
        assert!(!no_vault_saved(&Ok(status(true)), AccountStorage::Absent), "the vault was saved and the reply failed");
        assert!(!no_vault_saved(&stopped(), AccountStorage::Absent), "nobody knows if the vault was saved");
        for on_disk in [AccountStorage::Present, AccountStorage::Unreadable] {
            assert!(!no_vault_saved(&Ok(status(false)), on_disk), "{on_disk:?}");
            assert!(!no_vault_saved(&stopped(), on_disk), "{on_disk:?}");
        }
    }

    #[test]
    fn a_vault_file_is_found_in_the_engine_folder() {
        let dir = std::env::temp_dir().join(format!("peartube-vault-storage-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp folder");
        std::fs::write(dir.join("identity.json"), "{}").expect("write identity");
        let before = vault_storage(&dir);
        std::fs::write(dir.join("vault.enc"), "{}").expect("write vault");
        let after = vault_storage(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!((before, after), (AccountStorage::Absent, AccountStorage::Present));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use std::ffi::{c_int, c_long};

    use super::macos::owner_check;
    use super::{OwnerCheck, downscale_image_bytes};

    unsafe extern "C" {
        fn pt_owner_policy() -> c_int;
        fn pt_owner_result(la_error: c_long) -> c_int;
    }

    // Codes from LAError.h. Neither function shows a prompt.
    #[test]
    fn without_touch_id_macos_asks_for_the_password_and_only_no_password_is_no_lock() {
        // LAPolicyDeviceOwnerAuthentication: Touch ID or the password. 1 is Touch ID only.
        assert_eq!(unsafe { pt_owner_policy() }, 2);

        let check = |code| owner_check(unsafe { pt_owner_result(code) });
        assert_eq!(check(-5), OwnerCheck::NoLock, "PasscodeNotSet");
        for (code, name) in [(-6, "BiometryNotAvailable"), (-7, "BiometryNotEnrolled"), (-8, "BiometryLockout")] {
            assert_eq!(check(code), OwnerCheck::Failed, "{name}");
        }
        for (code, name) in [(-2, "UserCancel"), (-4, "SystemCancel"), (-9, "AppCancel")] {
            assert_eq!(check(code), OwnerCheck::Cancelled, "{name}");
        }
        for code in (-1100..=100).filter(|code| *code != -5) {
            assert!(!matches!(check(code), OwnerCheck::NoLock | OwnerCheck::Passed), "LAError {code}");
        }
    }

    #[test]
    fn without_a_main_window_nothing_is_hidden_from_capture() {
        assert!(!super::hide_main_window_from_capture());
    }

    #[test]
    fn downscales_oversized_png_and_preserves_small_png() {
        let small_rgba = vec![0x80u8; 16 * 24 * 4];
        let small_png = crate::thumbhash::rgba_to_png(16, 24, &small_rgba).expect("small png");
        let kept = downscale_image_bytes(small_png.clone(), 32, false);
        assert_eq!(kept, small_png, "small image within max_px must be kept untouched");

        let big_rgba = vec![0x42u8; 48 * 64 * 4];
        let big_png = crate::thumbhash::rgba_to_png(48, 64, &big_rgba).expect("big png");
        let shrunk = downscale_image_bytes(big_png.clone(), 32, false);
        assert_ne!(shrunk, big_png, "oversized image must be downscaled");
        assert!(
            shrunk.len() >= 3 && shrunk[0] == 0xff && shrunk[1] == 0xd8 && shrunk[2] == 0xff,
            "opaque downscaled image should encode as JPEG"
        );

        let shrunk_alpha = downscale_image_bytes(big_png, 32, true);
        assert!(
            shrunk_alpha.len() >= 8 && &shrunk_alpha[..8] == b"\x89PNG\r\n\x1a\n",
            "alpha-preserving downscaled image should encode as PNG"
        );
    }
}
