#ifndef PEARTUBE_PLAYER_H
#define PEARTUBE_PLAYER_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
/* All calls are serialized by the app on the main thread. The UIView remains
 * alive through destroy. No handle may be used after destroy. Returned UTF-8
 * strings belong to the caller and must be freed with peartube_player_string_free.
 * Failed calls return NULL / -1; last_error returns an owned diagnostic string.
 * destroy detaches immediately and retires the blocking Player off-main. */
typedef struct PearTubePlayer PearTubePlayer;

/* Host-supplied ByteSource callbacks for direct IPC playback without loopback HTTP.
 * `read_at` runs on a background read-ahead thread (never main) and returns bytes
 * read (>= 0, 0 = EOF) or -1 on error/cancel. `cancel` may run from any thread
 * and must unblock `read_at` promptly. `release` runs once after read-ahead joins. */
typedef int64_t (*peartube_source_read_fn)(void *ctx, uint64_t offset, uint8_t *buf, size_t len);
typedef void (*peartube_source_cancel_fn)(void *ctx);
typedef void (*peartube_source_release_fn)(void *ctx);

PearTubePlayer *peartube_player_create(void *ui_view);
int32_t peartube_player_open(PearTubePlayer *, const char *url, const char *soundfont_path);
int32_t peartube_player_open_source(
    PearTubePlayer *,
    int64_t known_size,
    const char *extension_hint,
    const char *soundfont_path,
    void *source_ctx,
    peartube_source_read_fn read_at,
    peartube_source_cancel_fn cancel,
    peartube_source_release_fn release);
int32_t peartube_player_frame(PearTubePlayer *, double width, double height);
int32_t peartube_player_play(PearTubePlayer *);
int32_t peartube_player_pause(PearTubePlayer *);
int32_t peartube_player_seek(PearTubePlayer *, int64_t position_ms);
int32_t peartube_player_select_audio(PearTubePlayer *, int32_t stream);
int32_t peartube_player_select_subtitle(PearTubePlayer *, int32_t stream);
int32_t peartube_player_suspend(PearTubePlayer *);
int32_t peartube_player_resume(PearTubePlayer *);
char *peartube_player_state(PearTubePlayer *);
char *peartube_player_last_error(void);
void peartube_player_string_free(char *);
void peartube_player_destroy(PearTubePlayer *);
#ifdef __cplusplus
}
#endif
#endif
