// SPDX-License-Identifier: AGPL-3.0-only
// One selected portal stream. Read pixels and the cursor from the same negotiated buffers.
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#include <pipewire/pipewire.h>
#include <spa/param/video/format-utils.h>

struct monitor {
    struct pw_main_loop *loop;
    struct pw_stream *stream;
    uint32_t width, height;
    int x, y;
    uint64_t cursor_sequence;
    uint8_t *pixels;
    bool has_frame;
};

static void format_changed(void *userdata, uint32_t id, const struct spa_pod *format)
{
    struct monitor *m = userdata;
    if (id != SPA_PARAM_Format) return;
    m->has_frame = false;
    m->x = m->y = -1;
    struct spa_video_info_raw raw = {0};
    if (!format || spa_format_video_raw_parse(format, &raw) < 0) return;
    uint32_t w = raw.size.width, h = raw.size.height;
    if (!w || !h || w > 16384 || h > 16384 || (uint64_t)w * h > 40 * 1024 * 1024 ||
        (raw.format != SPA_VIDEO_FORMAT_BGRx && raw.format != SPA_VIDEO_FORMAT_BGRA)) {
        pw_main_loop_quit(m->loop);
        return;
    }
    uint8_t *pixels = realloc(m->pixels, (size_t)w * h * 4);
    if (!pixels) { pw_main_loop_quit(m->loop); return; }
    m->pixels = pixels;
    m->width = w;
    m->height = h;
    uint8_t storage[512];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(storage, sizeof(storage));
    const struct spa_pod *params[] = {
        spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
            SPA_PARAM_META_type, SPA_POD_Id(SPA_META_Cursor),
            SPA_PARAM_META_size, SPA_POD_CHOICE_RANGE_Int((int)sizeof(struct spa_meta_cursor),
                                                        (int)sizeof(struct spa_meta_cursor), INT_MAX)),
        spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
            SPA_PARAM_BUFFERS_dataType, SPA_POD_CHOICE_FLAGS_Int((1 << SPA_DATA_MemFd) | (1 << SPA_DATA_MemPtr))),
        spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
            SPA_PARAM_META_type, SPA_POD_Id(SPA_META_Header), SPA_PARAM_META_size, SPA_POD_Int(sizeof(struct spa_meta_header))),
    };
    pw_stream_update_params(m->stream, params, 3);
}

static void process(void *userdata)
{
    struct monitor *m = userdata;
    struct pw_buffer *buffer;
    while ((buffer = pw_stream_dequeue_buffer(m->stream))) {
        struct spa_buffer *b = buffer->buffer;
        const struct spa_meta_header *header = spa_buffer_find_meta_data(b, SPA_META_Header, sizeof(*header));
        if (header && (header->flags & SPA_META_HEADER_FLAG_CORRUPTED)) {
            m->has_frame = false;
            m->x = m->y = -1;
            pw_stream_queue_buffer(m->stream, buffer);
            continue;
        }
        const struct spa_meta_cursor *cursor = spa_buffer_find_meta_data(b, SPA_META_Cursor, sizeof(*cursor));
        if (cursor) {
            m->x = cursor->id ? cursor->position.x : -1;
            m->y = cursor->id ? cursor->position.y : -1;
            ++m->cursor_sequence;
        }
        if (m->pixels && b->n_datas) {
            const struct spa_data *d = &b->datas[0];
            const struct spa_chunk *ch = d->chunk;
            size_t row = (size_t)m->width * 4;
            // KWin marks the pixel plane unusable on cursor-only updates. The previous image still applies.
            if (d->data && ch && ch->size && !(ch->flags & (SPA_CHUNK_FLAG_CORRUPTED | SPA_CHUNK_FLAG_EMPTY))) {
                m->has_frame = false;
                if (ch->stride >= (int32_t)row &&
                    ch->offset <= d->maxsize && ch->size <= d->maxsize - ch->offset &&
                    (uint64_t)(m->height - 1) * ch->stride + row <= ch->size) {
                    const uint8_t *src = (const uint8_t *)d->data + ch->offset;
                    for (uint32_t y = 0; y < m->height; ++y)
                        memcpy(m->pixels + y * row, src + (size_t)y * ch->stride, row);
                    m->has_frame = true;
                }
            }
        }
        pw_stream_queue_buffer(m->stream, buffer);
    }
}

static bool send_all(int fd, const void *data, size_t count)
{
    const uint8_t *p = data;
    while (count) {
        ssize_t n = send(fd, p, count, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        count -= n;
        p += n;
    }
    return true;
}

static void request(void *userdata, int fd, uint32_t mask)
{
    struct monitor *m = userdata;
    char op;
    if ((mask & (SPA_IO_HUP | SPA_IO_ERR)) || recv(fd, &op, 1, 0) != 1 || (op != 'F' && op != 'P')) {
        pw_main_loop_quit(m->loop);
        return;
    }
    char line[128];
    int len = snprintf(line, sizeof(line), "%c %u %u %d %d %llu\n", m->has_frame ? op : 'N',
                       m->width, m->height, m->x, m->y, (unsigned long long)m->cursor_sequence);
    if (!send_all(fd, line, len) || (op == 'F' && m->has_frame && !send_all(fd, m->pixels, (size_t)m->width * m->height * 4)))
        pw_main_loop_quit(m->loop);
}

static void state_changed(void *userdata, enum pw_stream_state old, enum pw_stream_state state, const char *error)
{
    (void)old;
    (void)error;
    struct monitor *m = userdata;
    if (state != PW_STREAM_STATE_STREAMING) m->has_frame = false;
    if (state == PW_STREAM_STATE_ERROR || state == PW_STREAM_STATE_UNCONNECTED)
        pw_main_loop_quit(m->loop);
}

static const struct pw_stream_events events = {
    PW_VERSION_STREAM_EVENTS, .state_changed = state_changed, .param_changed = format_changed, .process = process,
};

static int parse_id(const char *text, uint32_t *value)
{
    char *end = NULL;
    errno = 0;
    unsigned long n = strtoul(text, &end, 10);
    if (errno || end == text || *end || *text == '-' || n >= UINT32_MAX) return -1;
    *value = (uint32_t)n;
    return 0;
}

int main(int argc, char **argv)
{
    uint32_t fd, node, control;
    if (argc != 4 || parse_id(argv[1], &fd) || fd < 3 || fd > INT_MAX || parse_id(argv[2], &node) ||
        parse_id(argv[3], &control) || control < 3 || control > INT_MAX || control == fd) return 2;
    struct timeval timeout = {.tv_sec = 1};
    if (setsockopt(control, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) < 0) return 1;
    pw_init(NULL, NULL);
    struct monitor m = {.x = -1, .y = -1};
    m.loop = pw_main_loop_new(NULL);
    if (!m.loop) return 1;
    struct pw_context *context = pw_context_new(pw_main_loop_get_loop(m.loop), NULL, 0);
    if (!context) return 1;
    struct pw_core *core = pw_context_connect_fd(context, fd, NULL, 0);
    if (!core) return 1;
    m.stream = pw_stream_new(core, "Faro monitor", pw_properties_new(PW_KEY_MEDIA_TYPE, "Video",
                             PW_KEY_MEDIA_CATEGORY, "Capture", PW_KEY_MEDIA_ROLE, "Screen", NULL));
    if (!m.stream) return 1;
    struct spa_hook hook;
    pw_stream_add_listener(m.stream, &hook, &events, &m);
    pw_loop_add_io(pw_main_loop_get_loop(m.loop), control, SPA_IO_IN | SPA_IO_HUP | SPA_IO_ERR, false, request, &m);
    uint8_t storage[256];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(storage, sizeof(storage));
    const struct spa_pod *format = spa_pod_builder_add_object(&b, SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat,
        SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video), SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw),
        SPA_FORMAT_VIDEO_format, SPA_POD_CHOICE_ENUM_Id(3, SPA_VIDEO_FORMAT_BGRx, SPA_VIDEO_FORMAT_BGRx, SPA_VIDEO_FORMAT_BGRA));
    if (pw_stream_connect(m.stream, PW_DIRECTION_INPUT, node, PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS, &format, 1) < 0)
        return 1;
    pw_main_loop_run(m.loop);
    pw_stream_destroy(m.stream);
    pw_core_disconnect(core);
    pw_context_destroy(context);
    pw_main_loop_destroy(m.loop);
    free(m.pixels);
    pw_deinit();
    return 0;
}
