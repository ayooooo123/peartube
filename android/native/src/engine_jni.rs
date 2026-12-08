//! Direct JNI bridge for `com.peartube.shared.PearTubeNative` when `peartube-native-ffi`
//! is statically linked into `libpeartube.so` (`--features engine-rust-static`).
//!
//! Mirrors `android/jni/peartube_jni.c` while eliminating `libpeartube_jni.so`,
//! `libpeartube_native_ffi.so`, and `libc++_shared.so` from Rust-engine Android APKs.

#[cfg(feature = "engine-rust-static")]
use std::ffi::c_void;
#[cfg(feature = "engine-rust-static")]
use std::ptr;
#[cfg(feature = "engine-rust-static")]
use std::sync::{Mutex, OnceLock};

use jni::JNIEnv;
#[cfg(feature = "engine-rust-static")]
use jni::JavaVM;
#[cfg(feature = "engine-rust-static")]
use jni::objects::{GlobalRef, JByteArray};
use jni::objects::{JMethodID, JObject, JValue};
use jni::signature::{Primitive, ReturnType};
#[cfg(feature = "engine-rust-static")]
use jni::sys::{jint, jlong};
use jni::sys::jobject;

#[cfg(feature = "engine-rust-static")]
struct ActiveEngine {
    handle: *mut c_void,
    _consumer: GlobalRef,
}

// SAFETY: `handle` is an opaque integer token managed by `peartube-native-ffi`;
// `GlobalRef` is thread-safe across JNI threads until `pt_shutdown` stops the output thread.
#[cfg(feature = "engine-rust-static")]
unsafe impl Send for ActiveEngine {}

#[cfg(feature = "engine-rust-static")]
static LOCK: Mutex<Option<ActiveEngine>> = Mutex::new(None);
#[cfg(feature = "engine-rust-static")]
static VM: OnceLock<JavaVM> = OnceLock::new();
#[cfg(feature = "engine-rust-static")]
static ACCEPT_METHOD: OnceLock<JMethodID> = OnceLock::new();

fn deliver_with_env(env: &mut JNIEnv, target_raw: jobject, accept: JMethodID, slice: &[u8]) {
    let frame = env.with_local_frame(8, |env| -> jni::errors::Result<()> {
        let arr = env.byte_array_from_slice(slice)?;
        // SAFETY: `target_raw` is the `GlobalRef` kept alive in `LOCK` until `pt_shutdown` joins the output thread.
        let target = unsafe { JObject::from_raw(target_raw) };
        let obj_arg = JObject::from(arr);
        // SAFETY: `accept` is `Consumer.accept(Object)V` looked up on `java/util/function/Consumer`.
        let call_res = unsafe {
            env.call_method_unchecked(
                &target,
                accept,
                ReturnType::Primitive(Primitive::Void),
                &[JValue::Object(&obj_arg).as_jni()],
            )
        };
        // Do not delete the GlobalRef wrapper (`target`); `into_raw` leaves ownership in `LOCK`.
        let _ = target.into_raw();
        let _ = env.delete_local_ref(obj_arg);
        if env.exception_check().unwrap_or(false) || call_res.is_err() {
            let _ = env.exception_clear();
        }
        Ok(())
    });
    if frame.is_err() && env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
}

#[cfg(feature = "engine-rust-static")]
unsafe extern "C" fn deliver(user: *mut c_void, line: *const u8, len: usize) {
    let Some(vm) = VM.get() else { return };
    let Some(accept) = ACCEPT_METHOD.get().copied() else {
        return;
    };
    let Ok(mut env) = vm.attach_current_thread_as_daemon() else {
        return;
    };
    let slice = if len == 0 || line.is_null() {
        &[][..]
    } else {
        // SAFETY: `peartube-native-ffi` guarantees `line` is valid for `len` bytes during `deliver`.
        unsafe { std::slice::from_raw_parts(line, len) }
    };
    deliver_with_env(&mut env, user as jobject, accept, slice);
}

fn lookup_accept_method(env: &mut JNIEnv) -> Option<JMethodID> {
    let Ok(cls) = env.find_class("java/util/function/Consumer") else {
        let _ = env.exception_clear();
        return None;
    };
    let mid_res = env.get_method_id(&cls, "accept", "(Ljava/lang/Object;)V");
    let _ = env.delete_local_ref(cls);
    match mid_res {
        Ok(mid) => Some(mid),
        Err(_) => {
            let _ = env.exception_clear();
            None
        }
    }
}

#[cfg(feature = "engine-rust-static")]
fn ensure_vm_and_method(env: &mut JNIEnv) -> bool {
    if VM.get().is_none() {
        let Ok(vm) = env.get_java_vm() else {
            return false;
        };
        let _ = VM.set(vm);
    }
    if ACCEPT_METHOD.get().is_none() {
        let Some(mid) = lookup_accept_method(env) else {
            return false;
        };
        let _ = ACCEPT_METHOD.set(mid);
    }
    true
}

#[cfg(feature = "engine-rust-static")]
fn copy_bytes(env: &JNIEnv, array: &JByteArray) -> Option<Vec<u8>> {
    if array.is_null() {
        return Some(Vec::new());
    }
    env.convert_byte_array(array).ok()
}

#[cfg(feature = "engine-rust-static")]
fn init_common(env: &mut JNIEnv, config: JByteArray, on: JObject, binary: bool) -> jlong {
    if on.is_null() {
        return 0;
    }
    let mut guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_some() {
        return 0;
    }
    if !ensure_vm_and_method(env) {
        return 0;
    }
    let Some(bytes) = copy_bytes(env, &config) else {
        return 0;
    };
    let Ok(consumer) = env.new_global_ref(on) else {
        let _ = env.exception_clear();
        return 0;
    };
    let ptr = if bytes.is_empty() {
        ptr::null()
    } else {
        bytes.as_ptr()
    };
    let user = consumer.as_raw() as *mut c_void;
    let mut handle: *mut c_void = ptr::null_mut();
    // SAFETY: `ptr` is valid for `bytes.len()` during the call; `consumer` stays alive in `LOCK`
    // until `pt_shutdown` joins the output thread; `handle` is writable.
    let status = unsafe {
        if binary {
            peartube_native_ffi::pt_init_bytes(ptr, bytes.len(), Some(deliver), user, &mut handle)
        } else {
            peartube_native_ffi::pt_init(ptr, bytes.len(), Some(deliver), user, &mut handle)
        }
    };
    if status != peartube_native_ffi::PT_OK || handle.is_null() {
        return 0;
    }
    *guard = Some(ActiveEngine {
        handle,
        _consumer: consumer,
    });
    handle as isize as jlong
}

#[cfg(feature = "engine-rust-static")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptAbiVersion(
    _env: JNIEnv,
    _self: JObject,
) -> jint {
    peartube_native_ffi::pt_abi_version() as jint
}

#[cfg(feature = "engine-rust-static")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptInit(
    mut env: JNIEnv,
    _self: JObject,
    config: JByteArray,
    on: JObject,
) -> jlong {
    init_common(&mut env, config, on, false)
}

#[cfg(feature = "engine-rust-static")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptSendLine(
    env: JNIEnv,
    _self: JObject,
    handle: jlong,
    line: JByteArray,
) -> jint {
    let Some(bytes) = copy_bytes(&env, &line) else {
        return peartube_native_ffi::PT_ERR_NULL_ARG;
    };
    let ptr = if bytes.is_empty() {
        ptr::null()
    } else {
        bytes.as_ptr()
    };
    // SAFETY: `ptr` is valid for `bytes.len()` for the duration of this call.
    unsafe { peartube_native_ffi::pt_send_line(handle as isize as *mut c_void, ptr, bytes.len()) }
}

#[cfg(feature = "engine-rust-static")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptInitBytes(
    mut env: JNIEnv,
    _self: JObject,
    config: JByteArray,
    on: JObject,
) -> jlong {
    init_common(&mut env, config, on, true)
}

#[cfg(feature = "engine-rust-static")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptSendBytes(
    env: JNIEnv,
    _self: JObject,
    handle: jlong,
    chunk: JByteArray,
) -> jint {
    let Some(bytes) = copy_bytes(&env, &chunk) else {
        return peartube_native_ffi::PT_ERR_NULL_ARG;
    };
    let ptr = if bytes.is_empty() {
        ptr::null()
    } else {
        bytes.as_ptr()
    };
    // SAFETY: `ptr` is valid for `bytes.len()` for the duration of this call.
    unsafe { peartube_native_ffi::pt_send_bytes(handle as isize as *mut c_void, ptr, bytes.len()) }
}

#[cfg(feature = "engine-rust-static")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptSuspend(
    _env: JNIEnv,
    _self: JObject,
    handle: jlong,
    linger_ms: jlong,
) {
    // SAFETY: opaque handle token validated by `peartube-native-ffi`.
    unsafe { peartube_native_ffi::pt_suspend(handle as isize as *mut c_void, linger_ms as u64) };
}

#[cfg(feature = "engine-rust-static")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptResume(
    _env: JNIEnv,
    _self: JObject,
    handle: jlong,
) {
    // SAFETY: opaque handle token validated by `peartube-native-ffi`.
    unsafe { peartube_native_ffi::pt_resume(handle as isize as *mut c_void) };
}

#[cfg(feature = "engine-rust-static")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptShutdown(
    _env: JNIEnv,
    _self: JObject,
    handle: jlong,
) {
    let raw = handle as isize as *mut c_void;
    let mut guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // SAFETY: `pt_shutdown` joins the output thread before returning, so dropping `GlobalRef`
    // afterward cannot race with `deliver`.
    unsafe { peartube_native_ffi::pt_shutdown(raw) };
    if let Some(active) = guard.as_ref()
        && !raw.is_null()
        && active.handle == raw
    {
        *guard = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jni::sys::{JNI_ERR, JNI_FALSE, JNI_OK, JNI_TRUE, JNINativeInterface_, jboolean, jbyte, jbyteArray, jclass, jint, jmethodID, jsize, jvalue};
    use std::cell::RefCell;
    use std::ffi::c_char;
    use std::ptr;

    const ART_LOCAL_REF_LIMIT: usize = 512;
    const CONSUMER_GLOBAL_REF: jobject = 0xDEAD_BEEFusize as jobject;
    const FAKE_METHOD_ID: jmethodID = 0xCAFE_BABEusize as jmethodID;

    struct MockJniState {
        live_refs: Vec<usize>,
        frame_markers: Vec<usize>,
        peak_live_refs: usize,
        next_ref_id: usize,
        delete_local_ref_calls: usize,
        push_frame_calls: usize,
        pop_frame_calls: usize,
        delivered: Vec<Vec<u8>>,
        pending_payload: Vec<u8>,
        pending_exception: bool,
        fail_get_method_id: bool,
        throw_on_deliver_call: bool,
    }

    impl MockJniState {
        fn new() -> Self {
            Self {
                live_refs: Vec::new(),
                frame_markers: Vec::new(),
                peak_live_refs: 0,
                next_ref_id: 0x1000,
                delete_local_ref_calls: 0,
                push_frame_calls: 0,
                pop_frame_calls: 0,
                delivered: Vec::new(),
                pending_payload: Vec::new(),
                pending_exception: false,
                fail_get_method_id: false,
                throw_on_deliver_call: false,
            }
        }

        fn alloc_local_ref(&mut self) -> jobject {
            assert!(
                self.live_refs.len() < ART_LOCAL_REF_LIMIT,
                "ART JNI local ref table overflowed ({} live refs >= {ART_LOCAL_REF_LIMIT})",
                self.live_refs.len()
            );
            let id = self.next_ref_id;
            self.next_ref_id += 8;
            self.live_refs.push(id);
            self.peak_live_refs = self.peak_live_refs.max(self.live_refs.len());
            id as jobject
        }
    }

    thread_local! {
        static MOCK_JNI: RefCell<MockJniState> = RefCell::new(MockJniState::new());
    }

    unsafe extern "system" fn mock_push_local_frame(
        _env: *mut jni::sys::JNIEnv,
        _capacity: jint,
    ) -> jint {
        MOCK_JNI.with(|cell| {
            let mut st = cell.borrow_mut();
            st.push_frame_calls += 1;
            let mark = st.live_refs.len();
            st.frame_markers.push(mark);
        });
        JNI_OK
    }

    unsafe extern "system" fn mock_pop_local_frame(
        _env: *mut jni::sys::JNIEnv,
        result: jobject,
    ) -> jobject {
        assert!(result.is_null());
        MOCK_JNI.with(|cell| {
            let mut st = cell.borrow_mut();
            st.pop_frame_calls += 1;
            let mark = st.frame_markers.pop().expect("PopLocalFrame without PushLocalFrame");
            st.live_refs.truncate(mark);
        });
        ptr::null_mut()
    }

    unsafe extern "system" fn mock_delete_local_ref(
        _env: *mut jni::sys::JNIEnv,
        obj: jobject,
    ) {
        if obj.is_null() {
            return;
        }
        assert_ne!(
            obj, CONSUMER_GLOBAL_REF,
            "DeleteLocalRef must never be called on the GlobalRef consumer target"
        );
        MOCK_JNI.with(|cell| {
            let mut st = cell.borrow_mut();
            st.delete_local_ref_calls += 1;
            let pos = st
                .live_refs
                .iter()
                .position(|&id| id == obj as usize)
                .expect("DeleteLocalRef called on unknown or already-deleted local ref");
            st.live_refs.remove(pos);
        });
    }

    unsafe extern "system" fn mock_find_class(
        _env: *mut jni::sys::JNIEnv,
        _name: *const c_char,
    ) -> jclass {
        MOCK_JNI.with(|cell| cell.borrow_mut().alloc_local_ref() as jclass)
    }

    unsafe extern "system" fn mock_get_method_id(
        _env: *mut jni::sys::JNIEnv,
        cls: jclass,
        _name: *const c_char,
        _sig: *const c_char,
    ) -> jmethodID {
        MOCK_JNI.with(|cell| {
            let mut st = cell.borrow_mut();
            assert!(
                st.live_refs.contains(&(cls as usize)),
                "GetMethodID called with invalid/freed jclass local ref"
            );
            if st.fail_get_method_id {
                st.pending_exception = true;
                ptr::null_mut()
            } else {
                FAKE_METHOD_ID
            }
        })
    }

    unsafe extern "system" fn mock_new_byte_array(
        _env: *mut jni::sys::JNIEnv,
        len: jsize,
    ) -> jbyteArray {
        MOCK_JNI.with(|cell| {
            let mut st = cell.borrow_mut();
            st.pending_payload = vec![0u8; len.max(0) as usize];
            st.alloc_local_ref() as jbyteArray
        })
    }

    unsafe extern "system" fn mock_set_byte_array_region(
        _env: *mut jni::sys::JNIEnv,
        array: jbyteArray,
        start: jsize,
        len: jsize,
        buf: *const jbyte,
    ) {
        assert_eq!(start, 0);
        let slice = unsafe { std::slice::from_raw_parts(buf as *const u8, len.max(0) as usize) };
        MOCK_JNI.with(|cell| {
            let mut st = cell.borrow_mut();
            assert!(
                st.live_refs.contains(&(array as usize)),
                "SetByteArrayRegion called with invalid local ref"
            );
            st.pending_payload.clear();
            st.pending_payload.extend_from_slice(slice);
        });
    }

    unsafe extern "system" fn mock_call_void_method_a(
        _env: *mut jni::sys::JNIEnv,
        obj: jobject,
        method_id: jmethodID,
        args: *const jvalue,
    ) {
        assert_eq!(obj, CONSUMER_GLOBAL_REF);
        assert_eq!(method_id, FAKE_METHOD_ID);
        let arg0 = unsafe { (*args).l };
        MOCK_JNI.with(|cell| {
            let mut st = cell.borrow_mut();
            assert!(
                st.live_refs.contains(&(arg0 as usize)),
                "Consumer.accept arg must be a live local ref during call"
            );
            let payload = st.pending_payload.clone();
            st.delivered.push(payload);
            if st.throw_on_deliver_call {
                st.pending_exception = true;
            }
        });
    }

    unsafe extern "system" fn mock_exception_check(_env: *mut jni::sys::JNIEnv) -> jboolean {
        MOCK_JNI.with(|cell| if cell.borrow().pending_exception { JNI_TRUE } else { JNI_FALSE })
    }

    unsafe extern "system" fn mock_exception_clear(_env: *mut jni::sys::JNIEnv) {
        MOCK_JNI.with(|cell| {
            cell.borrow_mut().pending_exception = false;
        });
    }

    unsafe extern "system" fn mock_exception_occurred(_env: *mut jni::sys::JNIEnv) -> jni::sys::jthrowable {
        ptr::null_mut()
    }

    fn build_mock_interface() -> JNINativeInterface_ {
        // SAFETY: `JNINativeInterface_` is a plain C struct of nullable function pointers.
        let mut iface: JNINativeInterface_ = unsafe { std::mem::zeroed() };
        iface.FindClass = Some(mock_find_class);
        iface.GetMethodID = Some(mock_get_method_id);
        iface.PushLocalFrame = Some(mock_push_local_frame);
        iface.PopLocalFrame = Some(mock_pop_local_frame);
        iface.DeleteLocalRef = Some(mock_delete_local_ref);
        iface.NewByteArray = Some(mock_new_byte_array);
        iface.SetByteArrayRegion = Some(mock_set_byte_array_region);
        iface.CallVoidMethodA = Some(mock_call_void_method_a);
        iface.ExceptionCheck = Some(mock_exception_check);
        iface.ExceptionClear = Some(mock_exception_clear);
        iface.ExceptionOccurred = Some(mock_exception_occurred);
        iface
    }

    fn with_mock_env<F: FnOnce(&mut JNIEnv)>(f: F) {
        MOCK_JNI.with(|cell| {
            *cell.borrow_mut() = MockJniState::new();
        });
        let iface = build_mock_interface();
        let mut raw_env: *const JNINativeInterface_ = &iface;
        // SAFETY: `raw_env` points to a valid `JNINativeInterface_` for the test's duration.
        let mut env = unsafe { JNIEnv::from_raw(&mut raw_env as *mut *const JNINativeInterface_).unwrap() };
        f(&mut env);
    }

    #[test]
    fn deliver_with_env_survives_over_512_ipc_deliveries_without_leaking_local_refs() {
        with_mock_env(|env| {
            // SAFETY: `FAKE_METHOD_ID` is only passed back to our mock `CallVoidMethodA`.
            let accept = unsafe { JMethodID::from_raw(FAKE_METHOD_ID) };
            let total = 1_500usize;
            for i in 0..total {
                if i == 777 {
                    MOCK_JNI.with(|cell| cell.borrow_mut().throw_on_deliver_call = true);
                }
                let payload = if i % 10 == 0 {
                    Vec::new()
                } else {
                    format!("chunk-{i}").into_bytes()
                };
                deliver_with_env(env, CONSUMER_GLOBAL_REF, accept, &payload);
                if i == 777 {
                    MOCK_JNI.with(|cell| cell.borrow_mut().throw_on_deliver_call = false);
                }
            }

            MOCK_JNI.with(|cell| {
                let st = cell.borrow();
                assert_eq!(st.delivered.len(), total);
                assert_eq!(st.delivered[0], b"");
                assert_eq!(st.delivered[1], b"chunk-1");
                assert_eq!(st.delivered[total - 1], format!("chunk-{}", total - 1).as_bytes());
                assert_eq!(st.live_refs.len(), 0, "no JNI local refs may remain live after deliver");
                assert!(st.peak_live_refs <= 1, "peak live local refs should be <= 1, got {}", st.peak_live_refs);
                assert_eq!(st.push_frame_calls, total);
                assert_eq!(st.pop_frame_calls, total);
                assert_eq!(st.delete_local_ref_calls, total);
                assert!(!st.pending_exception, "pending exception must be cleared");
            });
        });
    }

    #[test]
    fn lookup_accept_method_deletes_class_local_ref_on_success_and_error() {
        with_mock_env(|env| {
            let mid = lookup_accept_method(env);
            assert!(mid.is_some());
            MOCK_JNI.with(|cell| {
                let mut st = cell.borrow_mut();
                assert_eq!(st.live_refs.len(), 0, "FindClass jclass local ref must be deleted on success");
                assert_eq!(st.delete_local_ref_calls, 1);
                st.fail_get_method_id = true;
            });

            let err_mid = lookup_accept_method(env);
            assert!(err_mid.is_none());
            MOCK_JNI.with(|cell| {
                let st = cell.borrow();
                assert_eq!(st.live_refs.len(), 0, "FindClass jclass local ref must be deleted on GetMethodID failure");
                assert_eq!(st.delete_local_ref_calls, 2);
                assert!(!st.pending_exception, "exception must be cleared on lookup failure");
            });
        });
    }

    #[allow(dead_code)]
    fn _unused_jni_err_check() -> jint {
        JNI_ERR
    }
}
