#ifndef PEARTUBE_TORRENT_H
#define PEARTUBE_TORRENT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct pt_bt_engine pt_bt_engine_t;
typedef struct pt_bt_cancel pt_bt_cancel_t;

/* status == 0 on success; HTTP-like status (>0) on failure with err != NULL */
typedef void (*pt_bt_json_cb)(void *ctx, int32_t status, const char *err, const char *json);
typedef void (*pt_bt_bytes_cb)(void *ctx, int32_t status, const char *err, const uint8_t *data, size_t len);

pt_bt_engine_t *pt_bt_create(const char *config_json);
int32_t         pt_bt_update_config(pt_bt_engine_t *engine, const char *config_json, char **out_err);
char           *pt_bt_status(pt_bt_engine_t *engine);
uint16_t        pt_bt_http_port(pt_bt_engine_t *engine); /* >0 when enable_http_server=true */

pt_bt_cancel_t *pt_bt_cancel_new(void);
void            pt_bt_cancel_trip(pt_bt_cancel_t *cancel);
void            pt_bt_cancel_free(pt_bt_cancel_t *cancel);

void pt_bt_resolve_magnet_async(
  pt_bt_engine_t *engine,
  const char *magnet,
  const char *opts_json,
  pt_bt_cancel_t *cancel,
  pt_bt_json_cb cb,
  void *ctx
);

void pt_bt_read_range_async(
  pt_bt_engine_t *engine,
  const char *session_id,
  uint64_t start,
  uint64_t end_inclusive,
  pt_bt_cancel_t *cancel,
  pt_bt_bytes_cb cb,
  void *ctx
);

void pt_bt_release_session_async(
  pt_bt_engine_t *engine,
  const char *session_id,
  pt_bt_json_cb cb,
  void *ctx
);

void pt_bt_string_free(char *s);
void pt_bt_destroy(pt_bt_engine_t *engine);

#ifdef __cplusplus
}
#endif

#endif /* PEARTUBE_TORRENT_H */
