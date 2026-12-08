//! Direct JNI bridge for `com.peartube.shared.PearTubeNative` when `peartube-native-ffi`
//! is statically linked into `libpeartube.so` (`--features engine-rust-static`).
//!
//! Mirrors `android/jni/peartube_jni.c` while eliminating `libpeartube_jni.so`,
//! `libpeartube_native_ffi.so`, and `libc++_shared.so` from Rust-engine Android APKs.

use std::ffi::c_void;
use std::ptr;
use std::sync::{Mutex, OnceLock};

use jni::JNIEnv;
use jni::JavaVM;
use jni::objects::{GlobalRef, JByteArray, JMethodID, JObject, JValue};
use jni::signature::{Primitive, ReturnType};
use jni::sys::{jint, jlong, jobject};

struct ActiveEngine {
    handle: *mut c_void,
    _consumer: GlobalRef,
}

// SAFETY: `handle` is an opaque integer token managed by `peartube-native-ffi`;
// `GlobalRef` is thread-safe across JNI threads until `pt_shutdown` stops the output thread.
unsafe impl Send for ActiveEngine {}

static LOCK: Mutex<Option<ActiveEngine>> = Mutex::new(None);
static VM: OnceLock<JavaVM> = OnceLock::new();
static ACCEPT_METHOD: OnceLock<JMethodID> = OnceLock::new();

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
    let Ok(arr) = env.byte_array_from_slice(slice) else {
        let _ = env.exception_clear();
        return;
    };
    // SAFETY: `user` is the raw `jobject` of the `GlobalRef` kept alive in `LOCK` until `pt_shutdown` joins the output thread.
    let target = unsafe { JObject::from_raw(user as jobject) };
    let obj_arg = JObject::from(arr);
    // SAFETY: `accept` is `Consumer.accept(Object)V` looked up on `java/util/function/Consumer`.
    let _ = unsafe {
        env.call_method_unchecked(
            &target,
            accept,
            ReturnType::Primitive(Primitive::Void),
            &[JValue::Object(&obj_arg).as_jni()],
        )
    };
    // Do not delete the GlobalRef wrapper (`target`); `into_raw` leaves ownership in `LOCK`.
    let _ = target.into_raw();
    drop(obj_arg);
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
}

fn ensure_vm_and_method(env: &mut JNIEnv) -> bool {
    if VM.get().is_none() {
        let Ok(vm) = env.get_java_vm() else {
            return false;
        };
        let _ = VM.set(vm);
    }
    if ACCEPT_METHOD.get().is_none() {
        let Ok(cls) = env.find_class("java/util/function/Consumer") else {
            let _ = env.exception_clear();
            return false;
        };
        let Ok(mid) = env.get_method_id(&cls, "accept", "(Ljava/lang/Object;)V") else {
            let _ = env.exception_clear();
            return false;
        };
        let _ = ACCEPT_METHOD.set(mid);
    }
    true
}

fn copy_bytes(env: &JNIEnv, array: &JByteArray) -> Option<Vec<u8>> {
    if array.is_null() {
        return Some(Vec::new());
    }
    env.convert_byte_array(array).ok()
}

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

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptAbiVersion(
    _env: JNIEnv,
    _self: JObject,
) -> jint {
    peartube_native_ffi::pt_abi_version() as jint
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptInit(
    mut env: JNIEnv,
    _self: JObject,
    config: JByteArray,
    on: JObject,
) -> jlong {
    init_common(&mut env, config, on, false)
}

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

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptInitBytes(
    mut env: JNIEnv,
    _self: JObject,
    config: JByteArray,
    on: JObject,
) -> jlong {
    init_common(&mut env, config, on, true)
}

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

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_shared_PearTubeNative_ptResume(
    _env: JNIEnv,
    _self: JObject,
    handle: jlong,
) {
    // SAFETY: opaque handle token validated by `peartube-native-ffi`.
    unsafe { peartube_native_ffi::pt_resume(handle as isize as *mut c_void) };
}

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
