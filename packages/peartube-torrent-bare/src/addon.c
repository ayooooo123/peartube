#include <assert.h>
#include <bare.h>
#include <js.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <uv.h>

#include "peartube_torrent.h"

#define PT_BT_MAX_READ_RANGE (16U * 1024U * 1024U)
#define PT_BT_ENGINE_MAGIC 0x50544245u
#define PT_BT_CANCEL_MAGIC 0x50544243u

typedef enum {
  BT_EV_JSON_DONE = 1,
  BT_EV_BYTES_DONE = 2
} bt_ev_kind_t;

typedef struct bare_bt_engine bare_bt_engine_t;

typedef struct bt_cancel_wrap {
  uint32_t magic;
  pt_bt_cancel_t *cancel;
} bt_cancel_wrap_t;

typedef struct bt_req {
  struct bt_req *prev;
  struct bt_req *next;
  bool in_active_list;
  bare_bt_engine_t *owner;
  js_deferred_t *deferred;
} bt_req_t;

typedef struct bt_ev {
  struct bt_ev *next;
  bt_ev_kind_t kind;
  bt_req_t *req;
  int32_t status;
  char *err;
  char *json;
  uint8_t *data;
  size_t len;
} bt_ev_t;

struct bare_bt_engine {
  uint32_t magic;
  uv_async_t async;
  uv_mutex_t lock;
  bt_ev_t *head;
  bt_ev_t *tail;
  bt_req_t *active_head;
  uint32_t pending_ops;
  uint32_t refs;

  pt_bt_engine_t *rust_engine;
  js_env_t *env;
  js_deferred_teardown_t *teardown;

  bool closing;
  bool exiting;
  bool async_closed;
  bool teardown_done;
};

static char *
dup_cstr(const char *s) {
  if (s == NULL) return NULL;
  size_t len = strlen(s);
  char *copy = (char *) malloc(len + 1);
  if (copy != NULL) {
    memcpy(copy, s, len + 1);
  }
  return copy;
}

static char *
get_js_utf8(js_env_t *env, js_value_t *val) {
  size_t len = 0;
  int err = js_get_value_string_utf8(env, val, NULL, 0, &len);
  if (err != 0) return NULL;
  char *buf = (char *) malloc(len + 1);
  if (buf == NULL) return NULL;
  err = js_get_value_string_utf8(env, val, (utf8_t *) buf, len + 1, NULL);
  if (err != 0) {
    free(buf);
    return NULL;
  }
  buf[len] = '\0';
  return buf;
}

static js_value_t *
build_error_value(js_env_t *env, const char *code_str, int32_t status, const char *msg) {
  js_value_t *code;
  js_value_t *message;
  js_value_t *err_val;
  int err = js_create_string_utf8(env, (const utf8_t *) (code_str ? code_str : "BT_ERR"), (size_t) -1, &code);
  assert(err == 0);
  err = js_create_string_utf8(env, (const utf8_t *) (msg ? msg : "BitTorrent error"), (size_t) -1, &message);
  assert(err == 0);
  err = js_create_error(env, code, message, &err_val);
  assert(err == 0);
  if (status > 0) {
    js_value_t *st;
    err = js_create_int32(env, status, &st);
    assert(err == 0);
    err = js_set_named_property(env, err_val, "status", st);
    assert(err == 0);
  }
  return err_val;
}

static void
free_event(bt_ev_t *ev) {
  if (ev == NULL) return;
  free(ev->err);
  free(ev->json);
  free(ev->data);
  free(ev);
}

static void
unlink_req_locked(bare_bt_engine_t *e, bt_req_t *req) {
  if (req == NULL || !req->in_active_list) return;
  if (req->prev != NULL) {
    req->prev->next = req->next;
  } else {
    e->active_head = req->next;
  }
  if (req->next != NULL) {
    req->next->prev = req->prev;
  }
  req->prev = NULL;
  req->next = NULL;
  req->in_active_list = false;
}

static void
release_engine_ref_locked(bare_bt_engine_t *e) {
  e->refs--;
  if (e->refs == 0) {
    e->magic = 0;
    uv_mutex_unlock(&e->lock);
    uv_mutex_destroy(&e->lock);
    free(e);
    return;
  }
  uv_mutex_unlock(&e->lock);
}

static void
begin_pending_op(bare_bt_engine_t *e) {
  if (e->pending_ops == 0 && !e->closing) {
    uv_ref((uv_handle_t *) &e->async);
  }
  e->pending_ops++;
}

static void
end_pending_op(bare_bt_engine_t *e) {
  if (e->pending_ops > 0) {
    e->pending_ops--;
    if (e->pending_ops == 0 && !e->closing) {
      uv_unref((uv_handle_t *) &e->async);
    }
  }
}

static void
enqueue_event_and_drop_tokio_ref(bare_bt_engine_t *e, bt_ev_t *ev) {
  uv_mutex_lock(&e->lock);
  if (e->closing) {
    if (ev->req != NULL) {
      unlink_req_locked(e, ev->req);
      free(ev->req);
      ev->req = NULL;
    }
    free_event(ev);
    release_engine_ref_locked(e);
    return;
  }
  ev->next = NULL;
  if (e->tail != NULL) {
    e->tail->next = ev;
  } else {
    e->head = ev;
  }
  e->tail = ev;
  uv_async_send(&e->async);
  release_engine_ref_locked(e);
}

/* ========================= Rust -> Queue Bridges ========================= */

static void
rust_json_done_bridge(void *ctx, int32_t status, const char *err, const char *json) {
  bt_req_t *req = (bt_req_t *) ctx;
  if (req == NULL) return;
  bare_bt_engine_t *e = req->owner;

  bt_ev_t *ev = (bt_ev_t *) calloc(1, sizeof(bt_ev_t));
  if (ev == NULL) {
    uv_mutex_lock(&e->lock);
    unlink_req_locked(e, req);
    free(req);
    release_engine_ref_locked(e);
    return;
  }
  ev->kind = BT_EV_JSON_DONE;
  ev->req = req;
  ev->status = status;
  ev->err = dup_cstr(err);
  ev->json = dup_cstr(json);
  enqueue_event_and_drop_tokio_ref(e, ev);
}

static void
rust_bytes_done_bridge(void *ctx, int32_t status, const char *err, const uint8_t *data, size_t len) {
  bt_req_t *req = (bt_req_t *) ctx;
  if (req == NULL) return;
  bare_bt_engine_t *e = req->owner;

  bt_ev_t *ev = (bt_ev_t *) calloc(1, sizeof(bt_ev_t));
  if (ev == NULL) {
    uv_mutex_lock(&e->lock);
    unlink_req_locked(e, req);
    free(req);
    release_engine_ref_locked(e);
    return;
  }
  ev->kind = BT_EV_BYTES_DONE;
  ev->req = req;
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
  enqueue_event_and_drop_tokio_ref(e, ev);
}

/* ========================= libuv Event Loop Drain ========================= */

static void
drain_events_on_loop(uv_async_t *handle) {
  bare_bt_engine_t *e = (bare_bt_engine_t *) handle->data;
  if (e == NULL) return;

  uv_mutex_lock(&e->lock);
  bt_ev_t *batch = e->head;
  e->head = NULL;
  e->tail = NULL;
  uv_mutex_unlock(&e->lock);

  js_env_t *env = e->env;

  while (batch != NULL) {
    bt_ev_t *ev = batch;
    batch = ev->next;

    uv_mutex_lock(&e->lock);
    bt_req_t *req = ev->req;
    js_deferred_t *d = NULL;
    if (req != NULL) {
      unlink_req_locked(e, req);
      d = req->deferred;
      req->deferred = NULL;
    }
    bool exiting = e->exiting;
    bool closing = e->closing;
    if (d != NULL && !closing) {
      end_pending_op(e);
    }
    uv_mutex_unlock(&e->lock);

    if (!exiting && d != NULL) {
      js_handle_scope_t *scope;
      int err = js_open_handle_scope(env, &scope);
      assert(err == 0);

      if (closing) {
        js_reject_deferred(env, d, build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
      } else if (ev->status != 0 || ev->err != NULL) {
        js_reject_deferred(env, d, build_error_value(env, "BT_ERR", ev->status > 0 ? ev->status : 500, ev->err));
      } else if (ev->kind == BT_EV_JSON_DONE) {
        js_value_t *jstr;
        err = js_create_string_utf8(env, (const utf8_t *) (ev->json ? ev->json : "{}"), (size_t) -1, &jstr);
        assert(err == 0);
        js_resolve_deferred(env, d, jstr);
      } else if (ev->kind == BT_EV_BYTES_DONE) {
        void *ab_data = NULL;
        js_value_t *ab_val = NULL;
        err = js_create_arraybuffer(env, ev->len, &ab_data, &ab_val);
        assert(err == 0);
        if (ev->len > 0 && ev->data != NULL && ab_data != NULL) {
          memcpy(ab_data, ev->data, ev->len);
        }
        js_resolve_deferred(env, d, ab_val);
      }

      err = js_close_handle_scope(env, scope);
      assert(err == 0);
    }

    free(req);
    ev->req = NULL;
    free_event(ev);
  }
}

/* ========================= Teardown & Close ========================= */

static void
on_async_closed(uv_handle_t *handle) {
  bare_bt_engine_t *e = (bare_bt_engine_t *) handle->data;
  if (e == NULL) return;

  uv_mutex_lock(&e->lock);
  bt_ev_t *batch = e->head;
  e->head = NULL;
  e->tail = NULL;
  e->async_closed = true;
  js_deferred_teardown_t *teardown = e->teardown_done ? e->teardown : NULL;
  if (teardown != NULL) e->teardown = NULL;
  uv_mutex_unlock(&e->lock);

  while (batch != NULL) {
    bt_ev_t *ev = batch;
    batch = ev->next;
    free(ev->req);
    free_event(ev);
  }

  if (teardown != NULL) {
    js_finish_deferred_teardown_callback(teardown);
  }

  uv_mutex_lock(&e->lock);
  release_engine_ref_locked(e);
}

static void
start_close_engine(bare_bt_engine_t *e) {
  if (e == NULL) return;

  uv_mutex_lock(&e->lock);
  if (e->closing) {
    uv_mutex_unlock(&e->lock);
    return;
  }
  e->closing = true;
  pt_bt_engine_t *rust_eng = e->rust_engine;
  e->rust_engine = NULL;
  bool exiting = e->exiting;
  js_env_t *env = e->env;

  size_t count = 0;
  for (bt_req_t *cur = e->active_head; cur != NULL; cur = cur->next) {
    if (cur->deferred != NULL) count++;
  }
  js_deferred_t *stack_buf[32];
  js_deferred_t **deferreds = NULL;
  size_t filled = 0;
  if (!exiting && env != NULL && count > 0) {
    deferreds = count <= 32 ? stack_buf : (js_deferred_t **) malloc(count * sizeof(js_deferred_t *));
  }
  bt_req_t *cur = e->active_head;
  while (cur != NULL) {
    bt_req_t *nxt = cur->next;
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
  e->pending_ops = 0;
  uv_mutex_unlock(&e->lock);

  if (!exiting && env != NULL && deferreds != NULL && filled > 0) {
    js_handle_scope_t *scope;
    if (js_open_handle_scope(env, &scope) == 0) {
      for (size_t i = 0; i < filled; i++) {
        js_reject_deferred(env, deferreds[i], build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
      }
      js_close_handle_scope(env, scope);
    }
  }
  if (deferreds != NULL && deferreds != stack_buf) {
    free(deferreds);
  }

  if (rust_eng != NULL) {
    pt_bt_destroy(rust_eng);
  }

  uv_ref((uv_handle_t *) &e->async);
  uv_close((uv_handle_t *) &e->async, on_async_closed);
}

static void
on_env_teardown(js_deferred_teardown_t *handle, void *data) {
  bare_bt_engine_t *e = (bare_bt_engine_t *) data;
  if (e == NULL) {
    js_finish_deferred_teardown_callback(handle);
    return;
  }

  uv_mutex_lock(&e->lock);
  e->exiting = true;
  e->teardown_done = true;
  bool already_closed = e->async_closed;
  if (already_closed) {
    e->teardown = NULL;
  }
  uv_mutex_unlock(&e->lock);

  if (already_closed) {
    js_finish_deferred_teardown_callback(handle);
  } else {
    start_close_engine(e);
  }

  uv_mutex_lock(&e->lock);
  release_engine_ref_locked(e);
}

static bare_bt_engine_t *
unwrap_engine_raw(js_env_t *env, js_value_t *val, bool allow_closed) {
  bool is_ext = false;
  bare_bt_engine_t *e = NULL;
  if (js_is_external(env, val, &is_ext) != 0 || !is_ext ||
      js_get_value_external(env, val, (void **) &e) != 0 ||
      e == NULL || e->magic != PT_BT_ENGINE_MAGIC) {
    js_throw_error(env, "EINVAL", "Expected BitTorrent engine handle");
    return NULL;
  }
  if (!allow_closed && (e->closing || e->rust_engine == NULL)) {
    js_throw_error(env, "BT_CLOSED", "BitTorrent engine handle is closed");
    return NULL;
  }
  return e;
}

/* ========================= Cancel External ========================= */

static void
finalize_cancel(js_env_t *env, void *data, void *hint) {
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
maybe_unwrap_cancel(js_env_t *env, js_value_t *val, bool *had_err) {
  *had_err = false;
  bool is_undef = false;
  bool is_null = false;
  if ((js_is_undefined(env, val, &is_undef) == 0 && is_undef) ||
      (js_is_null(env, val, &is_null) == 0 && is_null)) {
    return NULL;
  }
  bool is_ext = false;
  bt_cancel_wrap_t *w = NULL;
  if (js_is_external(env, val, &is_ext) != 0 || !is_ext ||
      js_get_value_external(env, val, (void **) &w) != 0 ||
      w == NULL || w->magic != PT_BT_CANCEL_MAGIC || w->cancel == NULL) {
    *had_err = true;
    js_throw_error(env, "EINVAL", "Invalid BitTorrent cancel handle");
    return NULL;
  }
  return w->cancel;
}

/* ========================= Exported JS Functions ========================= */

static js_value_t *
bare_bt_create(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 1;
  js_value_t *argv[1];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  char *cfg_json = argc >= 1 ? get_js_utf8(env, argv[0]) : NULL;

  uv_loop_t *loop = NULL;
  err = js_get_env_loop(env, &loop);
  assert(err == 0);

  pt_bt_engine_t *rust_eng = pt_bt_create(cfg_json);
  free(cfg_json);
  if (rust_eng == NULL) {
    js_throw_error(env, "BT_INIT", "Failed to initialize BitTorrent engine");
    return NULL;
  }

  bare_bt_engine_t *e = (bare_bt_engine_t *) calloc(1, sizeof(bare_bt_engine_t));
  if (e == NULL) {
    pt_bt_destroy(rust_eng);
    js_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  err = uv_mutex_init(&e->lock);
  assert(err == 0);

  e->magic = PT_BT_ENGINE_MAGIC;
  e->env = env;
  e->rust_engine = rust_eng;
  /* 1 ref for uv_async_t + 1 ref for deferred teardown callback */
  e->refs = 2;
  e->async.data = e;
  err = uv_async_init(loop, &e->async, drain_events_on_loop);
  assert(err == 0);
  uv_unref((uv_handle_t *) &e->async);

  err = js_add_deferred_teardown_callback(env, on_env_teardown, e, &e->teardown);
  assert(err == 0);

  js_value_t *ext;
  err = js_create_external(env, e, NULL, NULL, &ext);
  assert(err == 0);
  return ext;
}

static js_value_t *
bare_bt_update_config(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 2;
  js_value_t *argv[2];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  if (argc < 2) {
    js_throw_error(env, "EINVAL", "updateConfig(handle, configJson) requires 2 arguments");
    return NULL;
  }

  bare_bt_engine_t *e = unwrap_engine_raw(env, argv[0], false);
  if (e == NULL) return NULL;

  char *cfg_json = get_js_utf8(env, argv[1]);
  if (cfg_json == NULL) {
    js_throw_error(env, "EINVAL", "configJson must be a string");
    return NULL;
  }

  char *out_err = NULL;
  int32_t rc = pt_bt_update_config(e->rust_engine, cfg_json, &out_err);
  free(cfg_json);
  if (rc != 0) {
    js_value_t *err_val = build_error_value(env, "BT_ERR", rc, out_err ? out_err : "updateConfig failed");
    if (out_err != NULL) pt_bt_string_free(out_err);
    js_throw(env, err_val);
    return NULL;
  }
  if (out_err != NULL) pt_bt_string_free(out_err);
  return NULL;
}

static js_value_t *
bare_bt_status(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 1;
  js_value_t *argv[1];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  if (argc < 1) {
    js_throw_error(env, "EINVAL", "status(handle) requires a handle");
    return NULL;
  }

  bare_bt_engine_t *e = unwrap_engine_raw(env, argv[0], true);
  if (e == NULL) return NULL;
  if (e->closing || e->rust_engine == NULL) {
    js_value_t *null_val;
    err = js_get_null(env, &null_val);
    assert(err == 0);
    return null_val;
  }

  char *s = pt_bt_status(e->rust_engine);
  if (s == NULL) {
    js_value_t *null_val;
    err = js_get_null(env, &null_val);
    assert(err == 0);
    return null_val;
  }

  js_value_t *out;
  err = js_create_string_utf8(env, (const utf8_t *) s, (size_t) -1, &out);
  assert(err == 0);
  pt_bt_string_free(s);
  return out;
}

static js_value_t *
bare_bt_http_port(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 1;
  js_value_t *argv[1];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  if (argc < 1) {
    js_throw_error(env, "EINVAL", "httpPort(handle) requires a handle");
    return NULL;
  }
  bare_bt_engine_t *e = unwrap_engine_raw(env, argv[0], true);
  if (e == NULL) return NULL;
  uint32_t port = 0;
  if (!e->closing && e->rust_engine != NULL) {
    port = (uint32_t) pt_bt_http_port(e->rust_engine);
  }
  js_value_t *val;
  err = js_create_uint32(env, port, &val);
  assert(err == 0);
  return val;
}

static js_value_t *
bare_bt_create_cancel(js_env_t *env, js_callback_info_t *info) {
  (void) info;
  bt_cancel_wrap_t *w = (bt_cancel_wrap_t *) calloc(1, sizeof(bt_cancel_wrap_t));
  if (w == NULL) {
    js_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }
  pt_bt_cancel_t *cancel = pt_bt_cancel_new();
  if (cancel == NULL) {
    free(w);
    js_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }
  w->magic = PT_BT_CANCEL_MAGIC;
  w->cancel = cancel;
  js_value_t *ext;
  int err = js_create_external(env, w, finalize_cancel, NULL, &ext);
  assert(err == 0);
  return ext;
}

static js_value_t *
bare_bt_trip_cancel(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 1;
  js_value_t *argv[1];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  if (argc >= 1) {
    bool had_err = false;
    pt_bt_cancel_t *cancel = maybe_unwrap_cancel(env, argv[0], &had_err);
    if (had_err) return NULL;
    if (cancel != NULL) pt_bt_cancel_trip(cancel);
  }
  return NULL;
}

static pt_bt_engine_t *
track_pending_op(bare_bt_engine_t *e, bt_req_t *req) {
  uv_mutex_lock(&e->lock);
  if (e->closing || e->exiting || e->rust_engine == NULL) {
    uv_mutex_unlock(&e->lock);
    return NULL;
  }
  req->prev = NULL;
  req->next = e->active_head;
  if (e->active_head != NULL) {
    e->active_head->prev = req;
  }
  e->active_head = req;
  req->in_active_list = true;
  e->refs++;
  begin_pending_op(e);
  pt_bt_engine_t *rust_eng = e->rust_engine;
  uv_mutex_unlock(&e->lock);
  return rust_eng;
}

static js_value_t *
bare_bt_resolve_magnet(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 4;
  js_value_t *argv[4];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  if (argc < 2) {
    js_throw_error(env, "EINVAL", "resolveMagnet(handle, magnet[, optsJson, cancel]) requires 2+ arguments");
    return NULL;
  }

  bare_bt_engine_t *e = unwrap_engine_raw(env, argv[0], false);
  if (e == NULL) return NULL;

  char *magnet = get_js_utf8(env, argv[1]);
  if (magnet == NULL) {
    js_throw_error(env, "EINVAL", "magnet must be a string");
    return NULL;
  }
  char *opts_json = argc >= 3 ? get_js_utf8(env, argv[2]) : NULL;
  bool had_err = false;
  pt_bt_cancel_t *cancel = argc >= 4 ? maybe_unwrap_cancel(env, argv[3], &had_err) : NULL;
  if (had_err) {
    free(magnet);
    free(opts_json);
    return NULL;
  }

  bt_req_t *req = (bt_req_t *) calloc(1, sizeof(bt_req_t));
  if (req == NULL) {
    free(magnet);
    free(opts_json);
    js_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  js_deferred_t *deferred;
  js_value_t *promise;
  err = js_create_promise(env, &deferred, &promise);
  assert(err == 0);

  req->owner = e;
  req->deferred = deferred;

  pt_bt_engine_t *rust_eng = track_pending_op(e, req);
  if (rust_eng == NULL) {
    free(req);
    free(magnet);
    free(opts_json);
    js_reject_deferred(env, deferred, build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
    return promise;
  }

  pt_bt_resolve_magnet_async(
    rust_eng,
    magnet,
    opts_json ? opts_json : "{}",
    cancel,
    rust_json_done_bridge,
    req
  );

  free(magnet);
  free(opts_json);
  return promise;
}

static js_value_t *
bare_bt_read_range(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 5;
  js_value_t *argv[5];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  if (argc < 4) {
    js_throw_error(env, "EINVAL", "readRange(handle, sessionId, start, endInclusive[, cancel]) requires 4+ arguments");
    return NULL;
  }

  bare_bt_engine_t *e = unwrap_engine_raw(env, argv[0], false);
  if (e == NULL) return NULL;

  char *session_id = get_js_utf8(env, argv[1]);
  if (session_id == NULL) {
    js_throw_error(env, "EINVAL", "sessionId must be a string");
    return NULL;
  }

  int64_t start_i = -1;
  int64_t end_i = -1;
  js_get_value_int64(env, argv[2], &start_i);
  js_get_value_int64(env, argv[3], &end_i);
  if (start_i < 0 || end_i < start_i || (uint64_t) (end_i - start_i) >= PT_BT_MAX_READ_RANGE) {
    free(session_id);
    js_throw_error(env, "ERANGE", "Invalid or oversized readRange (max 16 MiB)");
    return NULL;
  }

  bool had_err = false;
  pt_bt_cancel_t *cancel = argc >= 5 ? maybe_unwrap_cancel(env, argv[4], &had_err) : NULL;
  if (had_err) {
    free(session_id);
    return NULL;
  }

  bt_req_t *req = (bt_req_t *) calloc(1, sizeof(bt_req_t));
  if (req == NULL) {
    free(session_id);
    js_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  js_deferred_t *deferred;
  js_value_t *promise;
  err = js_create_promise(env, &deferred, &promise);
  assert(err == 0);

  req->owner = e;
  req->deferred = deferred;

  pt_bt_engine_t *rust_eng = track_pending_op(e, req);
  if (rust_eng == NULL) {
    free(req);
    free(session_id);
    js_reject_deferred(env, deferred, build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
    return promise;
  }

  pt_bt_read_range_async(
    rust_eng,
    session_id,
    (uint64_t) start_i,
    (uint64_t) end_i,
    cancel,
    rust_bytes_done_bridge,
    req
  );

  free(session_id);
  return promise;
}

static js_value_t *
bare_bt_release_session(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 2;
  js_value_t *argv[2];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  if (argc < 2) {
    js_throw_error(env, "EINVAL", "releaseSession(handle, sessionId) requires 2 arguments");
    return NULL;
  }

  bare_bt_engine_t *e = unwrap_engine_raw(env, argv[0], false);
  if (e == NULL) return NULL;

  char *session_id = get_js_utf8(env, argv[1]);
  if (session_id == NULL) {
    js_throw_error(env, "EINVAL", "sessionId must be a string");
    return NULL;
  }

  bt_req_t *req = (bt_req_t *) calloc(1, sizeof(bt_req_t));
  if (req == NULL) {
    free(session_id);
    js_throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  js_deferred_t *deferred;
  js_value_t *promise;
  err = js_create_promise(env, &deferred, &promise);
  assert(err == 0);

  req->owner = e;
  req->deferred = deferred;

  pt_bt_engine_t *rust_eng = track_pending_op(e, req);
  if (rust_eng == NULL) {
    free(req);
    free(session_id);
    js_reject_deferred(env, deferred, build_error_value(env, "BT_CLOSED", 0, "BitTorrent engine closed"));
    return promise;
  }

  pt_bt_release_session_async(
    rust_eng,
    session_id,
    rust_json_done_bridge,
    req
  );

  free(session_id);
  return promise;
}

static js_value_t *
bare_bt_destroy(js_env_t *env, js_callback_info_t *info) {
  size_t argc = 1;
  js_value_t *argv[1];
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  if (argc < 1) {
    js_throw_error(env, "EINVAL", "destroy(handle) requires a handle");
    return NULL;
  }

  bare_bt_engine_t *e = unwrap_engine_raw(env, argv[0], true);
  if (e == NULL) return NULL;
  start_close_engine(e);
  return NULL;
}

static js_value_t *
torrent_exports(js_env_t *env, js_value_t *exports) {
  int err;

#define V(name, fn) \
  { \
    js_value_t *val; \
    err = js_create_function(env, name, (size_t) -1, fn, NULL, &val); \
    assert(err == 0); \
    err = js_set_named_property(env, exports, name, val); \
    assert(err == 0); \
  }

  V("create", bare_bt_create)
  V("updateConfig", bare_bt_update_config)
  V("status", bare_bt_status)
  V("httpPort", bare_bt_http_port)
  V("createCancel", bare_bt_create_cancel)
  V("tripCancel", bare_bt_trip_cancel)
  V("resolveMagnet", bare_bt_resolve_magnet)
  V("readRange", bare_bt_read_range)
  V("releaseSession", bare_bt_release_session)
  V("destroy", bare_bt_destroy)
#undef V

  return exports;
}

BARE_MODULE(torrent, torrent_exports)
