#include <node_api.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "peartube_torrent.h"

#define PT_BT_MAX_READ_RANGE (16U * 1024U * 1024U)
#define PT_BT_ENGINE_MAGIC 0x50544245u
#define PT_BT_CANCEL_MAGIC 0x50544243u

static const napi_type_tag NODE_BT_ENGINE_TAG = {
  0x9a21f41b6d1843b0ULL,
  0x8b4c9e2d1a075f11ULL
};

static const napi_type_tag NODE_BT_CANCEL_TAG = {
  0x9a21f41b6d1843b0ULL,
  0x8b4c9e2d1a075f22ULL
};

typedef enum {
  BT_EV_JSON_DONE = 1,
  BT_EV_BYTES_DONE = 2
} bt_ev_kind_t;

typedef struct node_bt_engine node_bt_engine_t;

typedef struct bt_cancel_wrap {
  uint32_t magic;
  pt_bt_cancel_t *cancel;
} bt_cancel_wrap_t;

typedef struct bt_node_ev {
  struct bt_node_ev *prev;
  struct bt_node_ev *next;
  bool in_active_list;
  bt_ev_kind_t kind;
  node_bt_engine_t *owner;
  napi_deferred deferred;
  int32_t status;
  char *err;
  char *json;
  uint8_t *data;
  size_t len;
} bt_node_ev_t;

struct node_bt_engine {
  uint32_t magic;
  pthread_mutex_t lock;
  napi_env env;
  napi_threadsafe_function tsfn;
  napi_ref ext_ref;
  pt_bt_engine_t *rust_engine;
  bt_node_ev_t *active_head;
  uint32_t pending_ops;
  uint32_t refs;
  bool closing;
  bool cleanup_registered;
};

static char *
dup_cstr(const char *s) {
  if (s == NULL) return NULL;
  size_t len = strlen(s);
  char *copy = (char *) malloc(len + 1);
  if (copy != NULL) memcpy(copy, s, len + 1);
  return copy;
}

static char *
get_napi_utf8(napi_env env, napi_value val) {
  napi_valuetype vt;
  if (napi_typeof(env, val, &vt) != napi_ok || vt != napi_string) return NULL;
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok) return NULL;
  char *buf = (char *) malloc(len + 1);
  if (buf == NULL) return NULL;
  if (napi_get_value_string_utf8(env, val, buf, len + 1, NULL) != napi_ok) {
    free(buf);
    return NULL;
  }
  buf[len] = '\0';
  return buf;
}

static napi_value
build_error_value(napi_env env, const char *code_str, int32_t status, const char *msg) {
  napi_value code, message, err_val;
  napi_create_string_utf8(env, code_str ? code_str : "BT_ERR", NAPI_AUTO_LENGTH, &code);
  napi_create_string_utf8(env, msg ? msg : "BitTorrent error", NAPI_AUTO_LENGTH, &message);
  napi_create_error(env, code, message, &err_val);
  if (status > 0) {
    napi_value st;
    napi_create_int32(env, status, &st);
    napi_set_named_property(env, err_val, "status", st);
  }
  return err_val;
}

static void
free_ev(bt_node_ev_t *ev) {
  if (ev == NULL) return;
  free(ev->err);
  free(ev->json);
  free(ev->data);
  free(ev);
}

static void
unlink_ev_locked(node_bt_engine_t *e, bt_node_ev_t *ev) {
  if (!ev->in_active_list) return;
  if (ev->prev != NULL) {
    ev->prev->next = ev->next;
  } else {
    e->active_head = ev->next;
  }
  if (ev->next != NULL) {
    ev->next->prev = ev->prev;
  }
  ev->prev = NULL;
  ev->next = NULL;
  ev->in_active_list = false;
}

static void
release_owner_ref_locked(node_bt_engine_t *e) {
  e->refs--;
  if (e->refs == 0) {
    e->magic = 0;
    pthread_mutex_unlock(&e->lock);
    pthread_mutex_destroy(&e->lock);
    free(e);
    return;
  }
  pthread_mutex_unlock(&e->lock);
}

static void
call_js_cb(napi_env env, napi_value js_cb, void *context, void *data) {
  (void) js_cb;
  (void) context;
  bt_node_ev_t *ev = (bt_node_ev_t *) data;
  if (ev == NULL) return;
  node_bt_engine_t *e = ev->owner;

  pthread_mutex_lock(&e->lock);
  unlink_ev_locked(e, ev);
  napi_deferred d = ev->deferred;
  ev->deferred = NULL;
  bool was_closing = e->closing;
  if (d != NULL && !was_closing && env != NULL && e->pending_ops > 0) {
    e->pending_ops--;
    if (e->pending_ops == 0) {
      if (e->tsfn != NULL) napi_unref_threadsafe_function(env, e->tsfn);
      if (e->ext_ref != NULL) napi_reference_unref(env, e->ext_ref, NULL);
    }
  }
  pthread_mutex_unlock(&e->lock);

  if (d != NULL && env != NULL) {
    if (was_closing) {
      napi_reject_deferred(env, d, build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
    } else if (ev->status != 0 || ev->err != NULL) {
      napi_reject_deferred(env, d, build_error_value(env, "BT_ERR", ev->status > 0 ? ev->status : 500, ev->err));
    } else if (ev->kind == BT_EV_JSON_DONE) {
      napi_value jstr;
      napi_create_string_utf8(env, ev->json ? ev->json : "{}", NAPI_AUTO_LENGTH, &jstr);
      napi_resolve_deferred(env, d, jstr);
    } else if (ev->kind == BT_EV_BYTES_DONE) {
      void *ab_data = NULL;
      napi_value ab_val = NULL;
      napi_create_arraybuffer(env, ev->len, &ab_data, &ab_val);
      if (ev->len > 0 && ev->data != NULL && ab_data != NULL) {
        memcpy(ab_data, ev->data, ev->len);
      }
      napi_resolve_deferred(env, d, ab_val);
    }
  }

  free_ev(ev);
  pthread_mutex_lock(&e->lock);
  release_owner_ref_locked(e);
}

static void
dispatch_ev_from_tokio(bt_node_ev_t *ev) {
  node_bt_engine_t *e = ev->owner;
  pthread_mutex_lock(&e->lock);
  if (e->closing || e->tsfn == NULL) {
    unlink_ev_locked(e, ev);
    free_ev(ev);
    release_owner_ref_locked(e);
    return;
  }
  napi_status st = napi_call_threadsafe_function(e->tsfn, ev, napi_tsfn_blocking);
  if (st != napi_ok) {
    unlink_ev_locked(e, ev);
    free_ev(ev);
    release_owner_ref_locked(e);
    return;
  }
  pthread_mutex_unlock(&e->lock);
}

static void
rust_json_done_bridge(void *ctx, int32_t status, const char *err, const char *json) {
  bt_node_ev_t *ev = (bt_node_ev_t *) ctx;
  if (ev == NULL) return;
  ev->kind = BT_EV_JSON_DONE;
  ev->status = status;
  ev->err = dup_cstr(err);
  ev->json = dup_cstr(json);
  dispatch_ev_from_tokio(ev);
}

static void
rust_bytes_done_bridge(void *ctx, int32_t status, const char *err, const uint8_t *data, size_t len) {
  bt_node_ev_t *ev = (bt_node_ev_t *) ctx;
  if (ev == NULL) return;
  ev->kind = BT_EV_BYTES_DONE;
  ev->status = status;
  ev->err = dup_cstr(err);
  if (status == 0 && len > 0 && data != NULL) {
    ev->data = (uint8_t *) malloc(len);
    if (ev->data == NULL) {
      ev->status = 500;
      free(ev->err);
      ev->err = dup_cstr("Out of memory copying range buffer");
      ev->len = 0;
    } else {
      memcpy(ev->data, data, len);
      ev->len = len;
    }
  }
  dispatch_ev_from_tokio(ev);
}

static void on_env_cleanup(void *arg);

static void
close_engine(node_bt_engine_t *e, bool from_env_cleanup, bool from_finalize) {
  if (e == NULL) return;

  pthread_mutex_lock(&e->lock);
  if (e->closing) {
    pthread_mutex_unlock(&e->lock);
    return;
  }
  e->closing = true;
  pt_bt_engine_t *rust_eng = e->rust_engine;
  e->rust_engine = NULL;
  napi_threadsafe_function tsfn = e->tsfn;
  e->tsfn = NULL;
  napi_ref ext_ref = e->ext_ref;
  e->ext_ref = NULL;
  bool remove_hook = !from_env_cleanup && e->cleanup_registered;
  e->cleanup_registered = false;
  napi_env env = e->env;
  bool can_touch_js = !from_env_cleanup && !from_finalize && env != NULL;

  size_t count = 0;
  for (bt_node_ev_t *cur = e->active_head; cur != NULL; cur = cur->next) {
    if (cur->deferred != NULL) count++;
  }
  napi_deferred stack_buf[32];
  napi_deferred *deferreds = NULL;
  size_t filled = 0;
  if (can_touch_js && count > 0) {
    deferreds = count <= 32 ? stack_buf : (napi_deferred *) malloc(count * sizeof(napi_deferred));
  }
  bt_node_ev_t *cur = e->active_head;
  while (cur != NULL) {
    bt_node_ev_t *nxt = cur->next;
    if (deferreds != NULL && cur->deferred != NULL && filled < count) {
      deferreds[filled++] = cur->deferred;
    }
    cur->deferred = NULL;
    cur->prev = NULL;
    cur->next = NULL;
    cur->in_active_list = false;
    cur = nxt;
  }
  e->active_head = NULL;
  bool had_pending = (e->pending_ops > 0);
  e->pending_ops = 0;
  pthread_mutex_unlock(&e->lock);

  if (can_touch_js) {
    if (deferreds != NULL && filled > 0) {
      napi_handle_scope scope;
      if (napi_open_handle_scope(env, &scope) == napi_ok) {
        for (size_t i = 0; i < filled; i++) {
          napi_reject_deferred(env, deferreds[i], build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
        }
        napi_close_handle_scope(env, scope);
      }
    }
    if (had_pending) {
      if (tsfn != NULL) napi_unref_threadsafe_function(env, tsfn);
      if (ext_ref != NULL) napi_reference_unref(env, ext_ref, NULL);
    }
  }
  if (deferreds != NULL && deferreds != stack_buf) {
    free(deferreds);
  }
  if (!from_env_cleanup && ext_ref != NULL) {
    napi_delete_reference(env, ext_ref);
  }

  if (remove_hook) {
    napi_remove_env_cleanup_hook(env, on_env_cleanup, e);
  }
  if (rust_eng != NULL) {
    pt_bt_destroy(rust_eng);
  }
  if (tsfn != NULL) {
    napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
  }

  pthread_mutex_lock(&e->lock);
  release_owner_ref_locked(e);
}

static void
on_env_cleanup(void *arg) {
  close_engine((node_bt_engine_t *) arg, true, false);
}

static void
finalize_engine(napi_env env, void *data, void *hint) {
  (void) env;
  (void) hint;
  node_bt_engine_t *e = (node_bt_engine_t *) data;
  if (e == NULL) return;
  close_engine(e, false, true);
  pthread_mutex_lock(&e->lock);
  release_owner_ref_locked(e);
}

static node_bt_engine_t *
unwrap_engine_raw(napi_env env, napi_value val, bool allow_closed) {
  napi_valuetype vt;
  bool is_tagged = false;
  node_bt_engine_t *e = NULL;
  if (napi_typeof(env, val, &vt) != napi_ok || vt != napi_external ||
      napi_check_object_type_tag(env, val, &NODE_BT_ENGINE_TAG, &is_tagged) != napi_ok ||
      !is_tagged ||
      napi_get_value_external(env, val, (void **) &e) != napi_ok ||
      e == NULL || e->magic != PT_BT_ENGINE_MAGIC) {
    napi_throw_error(env, "EINVAL", "Expected BitTorrent engine handle");
    return NULL;
  }
  if (!allow_closed && (e->closing || e->rust_engine == NULL)) {
    napi_throw_error(env, "BT_CLOSED", "BitTorrent engine handle is closed");
    return NULL;
  }
  return e;
}

static void
finalize_cancel(napi_env env, void *data, void *hint) {
  (void) env;
  (void) hint;
  bt_cancel_wrap_t *w = (bt_cancel_wrap_t *) data;
  if (w != NULL) {
    w->magic = 0;
    if (w->cancel != NULL) pt_bt_cancel_free(w->cancel);
    free(w);
  }
}

static pt_bt_cancel_t *
maybe_unwrap_cancel(napi_env env, napi_value val, bool *had_err) {
  *had_err = false;
  napi_valuetype vt;
  if (napi_typeof(env, val, &vt) != napi_ok) {
    *had_err = true;
    napi_throw_error(env, "EINVAL", "Invalid BitTorrent cancel handle");
    return NULL;
  }
  if (vt == napi_undefined || vt == napi_null) {
    return NULL;
  }
  bool is_tagged = false;
  bt_cancel_wrap_t *w = NULL;
  if (vt != napi_external ||
      napi_check_object_type_tag(env, val, &NODE_BT_CANCEL_TAG, &is_tagged) != napi_ok ||
      !is_tagged ||
      napi_get_value_external(env, val, (void **) &w) != napi_ok ||
      w == NULL || w->magic != PT_BT_CANCEL_MAGIC || w->cancel == NULL) {
    *had_err = true;
    napi_throw_error(env, "EINVAL", "Invalid BitTorrent cancel handle");
    return NULL;
  }
  return w->cancel;
}

static napi_value
node_bt_create(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

  char *cfg_json = argc >= 1 ? get_napi_utf8(env, argv[0]) : NULL;
  pt_bt_engine_t *rust_eng = pt_bt_create(cfg_json);
  free(cfg_json);
  if (rust_eng == NULL) {
    napi_throw_error(env, "BT_INIT", "Failed to initialize BitTorrent engine");
    return NULL;
  }

  node_bt_engine_t *e = (node_bt_engine_t *) calloc(1, sizeof(node_bt_engine_t));
  if (e == NULL) {
    pt_bt_destroy(rust_eng);
    napi_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  pthread_mutex_init(&e->lock, NULL);
  e->magic = PT_BT_ENGINE_MAGIC;
  e->env = env;
  e->rust_engine = rust_eng;
  e->refs = 2;

  napi_value async_name;
  napi_create_string_utf8(env, "peartube-torrent", NAPI_AUTO_LENGTH, &async_name);
  if (napi_create_threadsafe_function(env, NULL, NULL, async_name, 0, 1, NULL, NULL, e, call_js_cb, &e->tsfn) != napi_ok) {
    pt_bt_destroy(rust_eng);
    pthread_mutex_destroy(&e->lock);
    e->magic = 0;
    free(e);
    napi_throw_error(env, "BT_INIT", "Failed to create threadsafe function");
    return NULL;
  }
  napi_unref_threadsafe_function(env, e->tsfn);

  napi_add_env_cleanup_hook(env, on_env_cleanup, e);
  e->cleanup_registered = true;

  napi_value ext;
  if (napi_create_external(env, e, finalize_engine, NULL, &ext) != napi_ok) {
    close_engine(e, false, true);
    pthread_mutex_lock(&e->lock);
    release_owner_ref_locked(e);
    napi_throw_error(env, "ENOMEM", "Failed to create engine external");
    return NULL;
  }
  napi_type_tag_object(env, ext, &NODE_BT_ENGINE_TAG);
  napi_create_reference(env, ext, 0, &e->ext_ref);
  return ext;
}

static napi_value
node_bt_update_config(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) {
    napi_throw_error(env, "EINVAL", "updateConfig(handle, configJson) requires 2 arguments");
    return NULL;
  }

  node_bt_engine_t *e = unwrap_engine_raw(env, argv[0], false);
  if (e == NULL) return NULL;

  char *cfg_json = get_napi_utf8(env, argv[1]);
  if (cfg_json == NULL) {
    napi_throw_error(env, "EINVAL", "configJson must be a string");
    return NULL;
  }

  char *out_err = NULL;
  int32_t rc = pt_bt_update_config(e->rust_engine, cfg_json, &out_err);
  free(cfg_json);
  if (rc != 0) {
    napi_value err_val = build_error_value(env, "BT_ERR", rc, out_err ? out_err : "updateConfig failed");
    if (out_err != NULL) pt_bt_string_free(out_err);
    napi_throw(env, err_val);
    return NULL;
  }
  if (out_err != NULL) pt_bt_string_free(out_err);
  return NULL;
}

static napi_value
node_bt_status(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) {
    napi_throw_error(env, "EINVAL", "status(handle) requires a handle");
    return NULL;
  }

  node_bt_engine_t *e = unwrap_engine_raw(env, argv[0], true);
  if (e == NULL) return NULL;
  if (e->closing || e->rust_engine == NULL) {
    napi_value null_val;
    napi_get_null(env, &null_val);
    return null_val;
  }

  char *s = pt_bt_status(e->rust_engine);
  if (s == NULL) {
    napi_value null_val;
    napi_get_null(env, &null_val);
    return null_val;
  }

  napi_value out;
  napi_create_string_utf8(env, s, NAPI_AUTO_LENGTH, &out);
  pt_bt_string_free(s);
  return out;
}

static napi_value
node_bt_http_port(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) {
    napi_throw_error(env, "EINVAL", "httpPort(handle) requires a handle");
    return NULL;
  }
  node_bt_engine_t *e = unwrap_engine_raw(env, argv[0], true);
  if (e == NULL) return NULL;
  uint32_t port = 0;
  if (!e->closing && e->rust_engine != NULL) {
    port = (uint32_t) pt_bt_http_port(e->rust_engine);
  }
  napi_value val;
  napi_create_uint32(env, port, &val);
  return val;
}

static napi_value
node_bt_create_cancel(napi_env env, napi_callback_info info) {
  (void) info;
  bt_cancel_wrap_t *w = (bt_cancel_wrap_t *) calloc(1, sizeof(bt_cancel_wrap_t));
  if (w == NULL) {
    napi_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }
  pt_bt_cancel_t *cancel = pt_bt_cancel_new();
  if (cancel == NULL) {
    free(w);
    napi_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }
  w->magic = PT_BT_CANCEL_MAGIC;
  w->cancel = cancel;
  napi_value ext;
  if (napi_create_external(env, w, finalize_cancel, NULL, &ext) != napi_ok) {
    finalize_cancel(env, w, NULL);
    napi_throw_error(env, "ENOMEM", "Failed to create cancel external");
    return NULL;
  }
  napi_type_tag_object(env, ext, &NODE_BT_CANCEL_TAG);
  return ext;
}

static napi_value
node_bt_trip_cancel(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc >= 1) {
    bool had_err = false;
    pt_bt_cancel_t *cancel = maybe_unwrap_cancel(env, argv[0], &had_err);
    if (had_err) return NULL;
    if (cancel != NULL) pt_bt_cancel_trip(cancel);
  }
  return NULL;
}

static pt_bt_engine_t *
track_pending_op(napi_env env, node_bt_engine_t *e, bt_node_ev_t *ev) {
  pthread_mutex_lock(&e->lock);
  if (e->closing || e->rust_engine == NULL) {
    pthread_mutex_unlock(&e->lock);
    return NULL;
  }
  ev->prev = NULL;
  ev->next = e->active_head;
  if (e->active_head != NULL) {
    e->active_head->prev = ev;
  }
  e->active_head = ev;
  ev->in_active_list = true;
  e->refs++;
  if (e->pending_ops == 0) {
    if (e->tsfn != NULL) napi_ref_threadsafe_function(env, e->tsfn);
    if (e->ext_ref != NULL) napi_reference_ref(env, e->ext_ref, NULL);
  }
  e->pending_ops++;
  pt_bt_engine_t *rust_eng = e->rust_engine;
  pthread_mutex_unlock(&e->lock);
  return rust_eng;
}

static napi_value
node_bt_resolve_magnet(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) {
    napi_throw_error(env, "EINVAL", "resolveMagnet(handle, magnet[, optsJson, cancel]) requires 2+ arguments");
    return NULL;
  }

  node_bt_engine_t *e = unwrap_engine_raw(env, argv[0], false);
  if (e == NULL) return NULL;

  char *magnet = get_napi_utf8(env, argv[1]);
  if (magnet == NULL) {
    napi_throw_error(env, "EINVAL", "magnet must be a string");
    return NULL;
  }
  char *opts_json = argc >= 3 ? get_napi_utf8(env, argv[2]) : NULL;
  bool had_err = false;
  pt_bt_cancel_t *cancel = argc >= 4 ? maybe_unwrap_cancel(env, argv[3], &had_err) : NULL;
  if (had_err) {
    free(magnet);
    free(opts_json);
    return NULL;
  }

  bt_node_ev_t *ev = (bt_node_ev_t *) calloc(1, sizeof(bt_node_ev_t));
  if (ev == NULL) {
    free(magnet);
    free(opts_json);
    napi_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  napi_deferred deferred;
  napi_value promise;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
    free(ev);
    free(magnet);
    free(opts_json);
    napi_throw_error(env, "ENOMEM", "Failed to create promise");
    return NULL;
  }
  ev->owner = e;
  ev->deferred = deferred;

  pt_bt_engine_t *rust_eng = track_pending_op(env, e, ev);
  if (rust_eng == NULL) {
    free(ev);
    free(magnet);
    free(opts_json);
    napi_reject_deferred(env, deferred, build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
    return promise;
  }
  pt_bt_resolve_magnet_async(rust_eng, magnet, opts_json ? opts_json : "{}", cancel, rust_json_done_bridge, ev);

  free(magnet);
  free(opts_json);
  return promise;
}

static napi_value
node_bt_read_range(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 4) {
    napi_throw_error(env, "EINVAL", "readRange(handle, sessionId, start, endInclusive[, cancel]) requires 4+ arguments");
    return NULL;
  }

  node_bt_engine_t *e = unwrap_engine_raw(env, argv[0], false);
  if (e == NULL) return NULL;

  char *session_id = get_napi_utf8(env, argv[1]);
  if (session_id == NULL) {
    napi_throw_error(env, "EINVAL", "sessionId must be a string");
    return NULL;
  }

  int64_t start_i = -1;
  int64_t end_i = -1;
  napi_get_value_int64(env, argv[2], &start_i);
  napi_get_value_int64(env, argv[3], &end_i);
  if (start_i < 0 || end_i < start_i || (uint64_t) (end_i - start_i) >= PT_BT_MAX_READ_RANGE) {
    free(session_id);
    napi_throw_error(env, "ERANGE", "Invalid or oversized readRange (max 16 MiB)");
    return NULL;
  }

  bool had_err = false;
  pt_bt_cancel_t *cancel = argc >= 5 ? maybe_unwrap_cancel(env, argv[4], &had_err) : NULL;
  if (had_err) {
    free(session_id);
    return NULL;
  }

  bt_node_ev_t *ev = (bt_node_ev_t *) calloc(1, sizeof(bt_node_ev_t));
  if (ev == NULL) {
    free(session_id);
    napi_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  napi_deferred deferred;
  napi_value promise;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
    free(ev);
    free(session_id);
    napi_throw_error(env, "ENOMEM", "Failed to create promise");
    return NULL;
  }
  ev->owner = e;
  ev->deferred = deferred;

  pt_bt_engine_t *rust_eng = track_pending_op(env, e, ev);
  if (rust_eng == NULL) {
    free(ev);
    free(session_id);
    napi_reject_deferred(env, deferred, build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
    return promise;
  }
  pt_bt_read_range_async(rust_eng, session_id, (uint64_t) start_i, (uint64_t) end_i, cancel, rust_bytes_done_bridge, ev);

  free(session_id);
  return promise;
}

static napi_value
node_bt_release_session(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) {
    napi_throw_error(env, "EINVAL", "releaseSession(handle, sessionId) requires 2 arguments");
    return NULL;
  }

  node_bt_engine_t *e = unwrap_engine_raw(env, argv[0], false);
  if (e == NULL) return NULL;

  char *session_id = get_napi_utf8(env, argv[1]);
  if (session_id == NULL) {
    napi_throw_error(env, "EINVAL", "sessionId must be a string");
    return NULL;
  }

  bt_node_ev_t *ev = (bt_node_ev_t *) calloc(1, sizeof(bt_node_ev_t));
  if (ev == NULL) {
    free(session_id);
    napi_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  napi_deferred deferred;
  napi_value promise;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
    free(ev);
    free(session_id);
    napi_throw_error(env, "ENOMEM", "Failed to create promise");
    return NULL;
  }
  ev->owner = e;
  ev->deferred = deferred;

  pt_bt_engine_t *rust_eng = track_pending_op(env, e, ev);
  if (rust_eng == NULL) {
    free(ev);
    free(session_id);
    napi_reject_deferred(env, deferred, build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
    return promise;
  }
  pt_bt_release_session_async(rust_eng, session_id, rust_json_done_bridge, ev);

  free(session_id);
  return promise;
}

static napi_value
node_bt_destroy(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) {
    napi_throw_error(env, "EINVAL", "destroy(handle) requires a handle");
    return NULL;
  }
  node_bt_engine_t *e = unwrap_engine_raw(env, argv[0], true);
  if (e == NULL) return NULL;
  close_engine(e, false, false);
  return NULL;
}

static napi_value
torrent_node_init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
    { "create", NULL, node_bt_create, NULL, NULL, NULL, napi_default, NULL },
    { "updateConfig", NULL, node_bt_update_config, NULL, NULL, NULL, napi_default, NULL },
    { "status", NULL, node_bt_status, NULL, NULL, NULL, napi_default, NULL },
    { "httpPort", NULL, node_bt_http_port, NULL, NULL, NULL, napi_default, NULL },
    { "createCancel", NULL, node_bt_create_cancel, NULL, NULL, NULL, napi_default, NULL },
    { "tripCancel", NULL, node_bt_trip_cancel, NULL, NULL, NULL, napi_default, NULL },
    { "resolveMagnet", NULL, node_bt_resolve_magnet, NULL, NULL, NULL, napi_default, NULL },
    { "readRange", NULL, node_bt_read_range, NULL, NULL, NULL, napi_default, NULL },
    { "releaseSession", NULL, node_bt_release_session, NULL, NULL, NULL, napi_default, NULL },
    { "destroy", NULL, node_bt_destroy, NULL, NULL, NULL, napi_default, NULL }
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, torrent_node_init)
