/*
 * client-probe - deterministic raw Wayland client for the Shell frame.
 *
 * The client creates one xdg_toplevel, asks for server-side decoration when
 * the compositor implements xdg-decoration, and paints four solid quadrants
 * into a wl_shm ARGB8888 buffer.  Everything it observes is written as JSONL
 * to $SSD_FRAME_PROBE_LOG so a test harness can assert on the protocol traffic
 * without a toolkit in the way.
 *
 * Required:
 *   SSD_FRAME_PROBE_LOG=/path/to/log.jsonl
 *
 * Optional:
 *   WAYLAND_DISPLAY                        Wayland socket (standard)
 *   WIDTH=640 HEIGHT=400                   initial buffer size
 *   SSD_FRAME_PROBE_APP_ID=org.example.SsdFrameProbe
 *   SSD_FRAME_PROBE_TITLE=ssd-frame-probe
 *   SSD_FRAME_PROBE_DECORATION=server|client|kde-server|kde-client|none
 *                                            (default: server)
 *   SSD_FRAME_PROBE_CSD=1                    paint a client titlebar/edges and
 *                                            request client-side decoration;
 *                                            titlebar presses send
 *                                            xdg_toplevel.move, edge presses
 *                                            xdg_toplevel.resize
 *   SSD_FRAME_PROBE_CHILD=csd|ssd|kde-csd|kde-ssd
 *                                            create a second toplevel in the
 *                                            same process with that decoration
 *                                            request (mixed-window tests)
 *   SSD_FRAME_PROBE_CHILD_DELAY_MS=N         create the second toplevel later
 *   SSD_FRAME_PROBE_CURSOR_SHAPE=text        request a cursor-shape on the
 *                                            first pointer enter
 *   SSD_FRAME_PROBE_PRESENTATION=1           request wp_presentation feedback
 *   SSD_FRAME_PROBE_LATENCY=N                commit N animated frames and log
 *                                            commit->presented latency as JSONL
 *                                            ("latency" events, microseconds)
 *   SSD_FRAME_PROBE_PARTIAL_DAMAGE=1         after the first frames, only
 *                                            damage a 64x64 centre rectangle
 *                                            instead of the whole buffer
 *   SSD_FRAME_PROBE_XDG_OUTPUT=1             bind xdg-output and log events
 *   SSD_FRAME_PROBE_MARKER_GLOBAL=NAME       log whether the named global was
 *                                            present in the first registry
 *                                            roundtrip (routing profile)
 *   SSD_FRAME_PROBE_DND=1                    act as a drag-and-drop
 *                                            destination and log the offered
 *                                            MIME type, enter/motion/drop and
 *                                            the received payload
 *   SSD_FRAME_PROBE_TOPLEVEL_DRAG=1          start an xdg_toplevel_drag after
 *                                            the first pointer press/motion and
 *                                            log start/drop/cancel/finish
 *   SSD_FRAME_PROBE_TOPLEVEL_DRAG_DETACH=1   create a second xdg_toplevel
 *                                            (ssd-toplevel-detached) and
 *                                            attach it to the drag instead of
 *                                            the source toplevel
 *   SSD_FRAME_PROBE_DND_SOURCE=1             start a plain wl_data_source drag
 *                                            after the first press/motion and
 *                                            log start/send/drop/cancel/finish
 *   SSD_FRAME_PROBE_DND_MIME=text/plain;charset=utf-8
 *                                            comma-separated MIME offers for
 *                                            SSD_FRAME_PROBE_DND_SOURCE
 *   SSD_FRAME_PROBE_COLOR_MANAGER=1          bind wp_color_manager_v1 when
 *                                            advertised (full-profile routing)
 *   SSD_FRAME_PROBE_COMMIT_TIMING=1          bind wp_commit_timing_manager_v1
 *                                            when advertised (Mutter-only global
 *                                            for the CSD fallback test)
 *   SSD_FRAME_PROBE_TEXT_INPUT=1             enable text-input-v3 and log
 *                                            enter/preedit/commit/done
 *   SSD_FRAME_PROBE_TEXT_INPUT_V2=1          bind text-input-v3 at the
 *                                            advertised version (up to 2) and
 *                                            send a version-2 request
 *   SSD_FRAME_PROBE_AUX_CONNECTION=1         open a second idle Wayland
 *                                            connection from this process
 *                                            (same-PID multi-connection tests)
 *   SSD_FRAME_PROBE_SESSION=1                create an xdg_session_v1 and add
 *                                            the first toplevel under a name
 *   SSD_FRAME_PROBE_SESSION_ID=id             restore this session instead of
 *                                            creating a new one
 *   SSD_FRAME_PROBE_TOPLEVEL_NAME=NAME       session toplevel name (default
 *                                            "main")
 *   SSD_FRAME_PROBE_TABLET=1                 bind tablet-v2 and log
 *                                            tablet/tool discovery and tool events
 *   SSD_FRAME_PROBE_POPUP=1                   create an xdg_popup after the
 *                                            first configure (proxy tests)
 *   SSD_FRAME_PROBE_EXIT_ON=close|key:KEY|click|never
 *   SSD_FRAME_PROBE_EXIT_AFTER_MS=N
 *   SSD_FRAME_PROBE_CRASH_AFTER_MS=N         (raises SIGSEGV)
 *   SSD_FRAME_PROBE_RENAME_AFTER_MS=N
 *   SSD_FRAME_PROBE_NEW_TITLE=...
 *   SSD_FRAME_PROBE_FULLSCREEN_AFTER_MS=N
 *   SSD_FRAME_PROBE_MAX_FRAMES=N             0 = unlimited
 *   SSD_FRAME_PROBE_RESIZE_ON_CONFIGURE=0|1  (default: 1)
 *
 * Exit status is 0 for close/key/click/timeout/max-frames, 1 for a display or
 * protocol error, 2 for a configuration error, and SIGSEGV for the crash test.
 *
 * Build with tests/build-probe.sh.
 */

#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <linux/input-event-codes.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include <wayland-client.h>
#include <xkbcommon/xkbcommon.h>

#include "cursor-shape-v1-client-protocol.h"
#include "org-kde-kwin-server-decoration-client-protocol.h"
#include "presentation-time-client-protocol.h"
#include "xdg-decoration-unstable-v1-client-protocol.h"
#include "xdg-output-unstable-v1-client-protocol.h"
#include "xdg-session-management-v1-client-protocol.h"
#include "xdg-shell-client-protocol.h"
#include "xdg-toplevel-drag-v1-client-protocol.h"
#include "text-input-unstable-v3-client-protocol.h"
#include "tablet-v2-client-protocol.h"
#include "color-management-v1-client-protocol.h"
#include "commit-timing-v1-client-protocol.h"

#define DEFAULT_APP_ID "org.example.SsdFrameProbe"
#define DEFAULT_TITLE "ssd-frame-probe"
#define DEFAULT_NEW_TITLE "ssd-frame-probe renamed"
#define DEFAULT_WIDTH 640
#define DEFAULT_HEIGHT 400
#define MAX_DIMENSION 8192
#define MAX_PENDING_STATES 16

/* Quadrant colours, RGB.  The buffer is ARGB8888 in native byte order. */
#define COLOR_RED 0xeb4034u
#define COLOR_GREEN 0x2ec27eu
#define COLOR_BLUE 0x3584e4u
#define COLOR_YELLOW 0xf8e45cu
#define COLOR_BORDER 0x11151cu
#define COLOR_CROSS 0xffffffffu

#define UNUSED(value) ((void)(value))

enum exit_on_mode {
    EXIT_ON_NEVER,
    EXIT_ON_CLOSE,
    EXIT_ON_KEY,
    EXIT_ON_CLICK,
};

enum decoration_request {
    DECORATION_SERVER,
    DECORATION_CLIENT,
    DECORATION_NONE,
};

struct probe;
struct child_window;

struct shm_buffer {
    struct probe *probe;
    struct wl_buffer *wl;
    uint8_t *data;
    size_t size;
    int width;
    int height;
    int stride;
    bool busy;    /* the compositor has not released it yet */
    bool current; /* attached by the most recent commit */
    struct shm_buffer *next;
};

struct probe {
    struct wl_display *display;
    struct wl_registry *registry;
    /* Optional second display connection from this same process. Toolkits
     * such as Qt may open one for auxiliary objects while the window-bearing
     * connection is separate. */
    bool aux_connection;
    struct wl_display *aux_display;
    struct wl_registry *aux_registry;
    struct wl_compositor *compositor;
    struct wl_shm *shm;
    struct xdg_wm_base *wm_base;
    struct zxdg_decoration_manager_v1 *decoration_manager;
    struct org_kde_kwin_server_decoration_manager *kde_decoration_manager;
    struct wl_seat *seat;
    struct wl_output *output;

    struct wl_surface *surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *toplevel;
    struct zxdg_toplevel_decoration_v1 *decoration;
    struct org_kde_kwin_server_decoration *kde_decoration;
    struct wl_callback *frame_cb;

    struct wl_pointer *pointer;
    struct wl_keyboard *keyboard;
    struct wl_data_device_manager *data_device_manager;
    struct wl_data_device *data_device;
    struct wl_data_offer *dnd_offer;
    struct xdg_toplevel_drag_manager_v1 *toplevel_drag_manager;
    struct xdg_toplevel_drag_v1 *toplevel_drag;
    struct wl_data_source *drag_source;
    const char *drag_source_prefix;
    bool toplevel_drag_enabled;
    bool toplevel_drag_detach;
    bool toplevel_drag_started;
    /* Second toplevel attached to the drag in detach mode. */
    struct child_window *detached;
    bool dnd_source_enabled;
    bool dnd_source_started;
    const char *dnd_source_mime;
    bool press_active;
    uint32_t press_serial;
    uint32_t press_time;
    double press_x;
    double press_y;
    struct zwp_text_input_manager_v3 *text_input_manager;
    struct zwp_text_input_v3 *text_input;
    bool text_input_enabled;
    /* Bind text-input-v3 at the advertised version (up to 2) and use a
     * version-2 request. This reproduces clients such as Qt that rely on the
     * version they were shown, even if the replayed backend speaks less. */
    bool text_input_v2;
    uint32_t text_input_manager_version;
    struct zwp_tablet_manager_v2 *tablet_manager;
    struct zwp_tablet_seat_v2 *tablet_seat;
    struct zwp_tablet_v2 *tablet;
    struct zwp_tablet_tool_v2 *tablet_tool;
    bool tablet_enabled;
    struct wp_color_manager_v1 *color_manager;
    bool bind_color_manager;
    struct wp_commit_timing_manager_v1 *commit_timing_manager;
    bool bind_commit_timing;
    bool dnd;
    bool dnd_accepted;
    char dnd_mime[256];
    int dnd_motions;
    /* Same-connection toplevel-drag drops cannot block in read(): the source's
     * send event still has to be dispatched on this connection. */
    int dnd_read_fd;
    char dnd_read_buf[65536];
    size_t dnd_read_len;
    bool dnd_read_pending;
    struct wp_cursor_shape_manager_v1 *cursor_shape_manager;
    struct wp_cursor_shape_device_v1 *cursor_shape_device;
    const char *cursor_shape;
    struct wp_presentation *presentation;
    struct wp_presentation_feedback *presentation_feedback;
    bool presentation_requested;
    struct zxdg_output_manager_v1 *xdg_output_manager;
    struct zxdg_output_v1 *xdg_output;
    bool xdg_output_done;

    /* xdg-session-management-v1: optionally create/restore a session and
     * attach this toplevel under a name before the first commit. */
    struct xdg_session_manager_v1 *session_manager;
    struct xdg_session_v1 *session;
    struct xdg_toplevel_session_v1 *toplevel_session;
    bool session_enabled;
    bool session_attached;
    bool session_was_restored;
    const char *session_request_id;
    const char *session_name;
    char session_id[256];

    struct shm_buffer *buffers;
    struct shm_buffer *current_buffer;

    struct xkb_context *xkb_context;
    struct xkb_keymap *xkb_keymap;
    struct xkb_state *xkb_state;
    void *keymap_map;
    size_t keymap_size;

    FILE *log;
    struct timespec start;

    const char *app_id;
    const char *title;
    const char *new_title;
    const char *exit_key;
    /* Optional global whose presence in the first registry roundtrip is
     * logged; used to check routing profile transparency. */
    const char *marker_global;
    bool marker_seen;

    enum exit_on_mode exit_on;
    enum decoration_request decoration_request;
    const char *decoration_name;
    bool use_kde;
    bool resize_on_configure;
    bool csd;
    bool move_sent;
    bool resize_sent;
    struct wl_surface *pointer_surface;
    double pointer_x;
    double pointer_y;
    unsigned int max_frames;
    /* commit -> presented latency samples (SSD_FRAME_PROBE_LATENCY=N). */
    unsigned int latency_max;
    bool partial_damage;
    unsigned int latency_done;
    unsigned long latency_commit_us;
    bool latency_pending;

    long exit_after_ms;
    long crash_after_ms;
    long rename_after_ms;
    bool rename_done;
    long fullscreen_after_ms;
    bool fullscreen_done;

    int width;
    int height;
    unsigned int frames;
    unsigned int configure_count;
    unsigned int output_count;
    bool argb8888;
    bool configured;
    bool decoration_configured;
    bool buffer_attached;
    bool running;
    int exit_code;
    const char *exit_reason;
    char error_detail[256];

    int32_t pending_width;
    int32_t pending_height;
    uint32_t pending_states[MAX_PENDING_STATES];
    size_t pending_state_count;

    const char *protocol_interface;
    uint32_t protocol_code;
    uint32_t protocol_id;

    /* Optional second toplevel for mixed SSD/CSD tests. */
    const char *child_mode;
    struct child_window *child;
    long child_after_ms;
    bool child_created;

    /* Optional xdg_popup, used to verify popup routing through a proxy. */
    bool popup;
    bool popup_sent;
    bool popup_configured;
    struct wl_surface *popup_surface;
    struct xdg_surface *popup_xdg_surface;
    struct xdg_popup *popup_object;
    struct shm_buffer *popup_buffer;
};

struct child_window {
    struct probe *probe;
    const char *title;
    struct wl_surface *surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *toplevel;
    struct zxdg_toplevel_decoration_v1 *decoration;
    struct org_kde_kwin_server_decoration *kde_decoration;
    struct shm_buffer *current;
    int width;
    int height;
    int pending_width;
    int pending_height;
    bool ssd;
    bool kde;
    bool configured;
    bool deco_configured;
    bool attached;
};

/* ------------------------------------------------------------------ */
/* Logging                                                            */
/* ------------------------------------------------------------------ */

static double epoch_seconds(void)
{
    struct timespec ts;

    clock_gettime(CLOCK_REALTIME, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1000000000.0;
}

static double elapsed_ms(const struct probe *probe)
{
    struct timespec now;

    clock_gettime(CLOCK_MONOTONIC, &now);
    return (double)(now.tv_sec - probe->start.tv_sec) * 1000.0 +
           (double)(now.tv_nsec - probe->start.tv_nsec) / 1000000.0;
}

static unsigned long monotonic_us(void)
{
    struct timespec now;

    clock_gettime(CLOCK_MONOTONIC, &now);
    return (unsigned long)now.tv_sec * 1000000UL +
           (unsigned long)now.tv_nsec / 1000UL;
}

static void json_escape(FILE *out, const char *text)
{
    const unsigned char *cursor = (const unsigned char *)text;

    if (!text)
        return;

    while (*cursor) {
        unsigned char c = *cursor++;

        switch (c) {
        case '"':
            fputs("\\\"", out);
            break;
        case '\\':
            fputs("\\\\", out);
            break;
        case '\b':
            fputs("\\b", out);
            break;
        case '\f':
            fputs("\\f", out);
            break;
        case '\n':
            fputs("\\n", out);
            break;
        case '\r':
            fputs("\\r", out);
            break;
        case '\t':
            fputs("\\t", out);
            break;
        default:
            if (c < 0x20)
                fprintf(out, "\\u%04x", c);
            else
                fputc(c, out);
            break;
        }
    }
}

static void log_begin(struct probe *probe, const char *event)
{
    if (!probe->log)
        return;

    fprintf(probe->log,
            "{\"event\":\"%s\",\"pid\":%ld,\"time\":%.3f,\"elapsed_ms\":%.3f",
            event, (long)getpid(), epoch_seconds(), elapsed_ms(probe));
}

static void log_string(struct probe *probe, const char *name, const char *value)
{
    if (!probe->log)
        return;

    fprintf(probe->log, ",\"%s\":\"", name);
    json_escape(probe->log, value ? value : "");
    fputc('"', probe->log);
}

static void log_int(struct probe *probe, const char *name, long value)
{
    if (!probe->log)
        return;

    fprintf(probe->log, ",\"%s\":%ld", name, value);
}

static void log_uint(struct probe *probe, const char *name, unsigned long value)
{
    if (!probe->log)
        return;

    fprintf(probe->log, ",\"%s\":%lu", name, value);
}

static void log_double(struct probe *probe, const char *name, double value)
{
    if (!probe->log)
        return;

    fprintf(probe->log, ",\"%s\":%.3f", name, value);
}

static void log_bool(struct probe *probe, const char *name, bool value)
{
    if (!probe->log)
        return;

    fprintf(probe->log, ",\"%s\":%s", name, value ? "true" : "false");
}

static void log_finish(struct probe *probe)
{
    if (!probe->log)
        return;

    fputs("}\n", probe->log);
    fflush(probe->log);
}

static void log_event(struct probe *probe, const char *event, const char *format,
                      ...)
{
    va_list arguments;

    if (!probe->log)
        return;

    log_begin(probe, event);
    va_start(arguments, format);
    vfprintf(probe->log, format, arguments);
    va_end(arguments);
    log_finish(probe);
}

static void log_exit(struct probe *probe)
{
    if (!probe->log)
        return;

    log_begin(probe, "exit");
    log_string(probe, "reason", probe->exit_reason ? probe->exit_reason : "unknown");
    log_int(probe, "code", probe->exit_code);
    log_uint(probe, "frames", probe->frames);
    log_int(probe, "width", probe->width);
    log_int(probe, "height", probe->height);
    log_bool(probe, "configured", probe->configured);
    log_uint(probe, "configures", probe->configure_count);
    if (probe->error_detail[0])
        log_string(probe, "error", probe->error_detail);
    if (probe->protocol_interface) {
        log_string(probe, "protocol_interface", probe->protocol_interface);
        log_uint(probe, "protocol_code", probe->protocol_code);
        log_uint(probe, "protocol_id", probe->protocol_id);
    }
    log_finish(probe);
}

static void request_exit(struct probe *probe, const char *reason, int code)
{
    if (!probe->running)
        return;

    probe->running = false;
    probe->exit_reason = reason;
    probe->exit_code = code;
}

/* ------------------------------------------------------------------ */
/* Configuration                                                      */
/* ------------------------------------------------------------------ */

static const char *env_string(const char *name, const char *fallback)
{
    const char *value = getenv(name);

    return (value && *value) ? value : fallback;
}

static bool parse_long(const char *text, long *result)
{
    char *end = NULL;
    long value;

    if (!text || !*text)
        return false;

    errno = 0;
    value = strtol(text, &end, 10);
    if (errno != 0 || !end || *end != '\0')
        return false;

    *result = value;
    return true;
}

static long env_nonnegative(const char *name, long fallback)
{
    const char *value = getenv(name);
    long parsed;

    if (!value || !*value)
        return fallback;
    if (!parse_long(value, &parsed) || parsed < 0)
        return fallback;
    return parsed;
}

static bool env_flag(const char *name, bool fallback)
{
    const char *value = getenv(name);

    if (!value || !*value)
        return fallback;
    if (!strcmp(value, "1") || !strcasecmp(value, "true") ||
        !strcasecmp(value, "yes") || !strcasecmp(value, "on"))
        return true;
    if (!strcmp(value, "0") || !strcasecmp(value, "false") ||
        !strcasecmp(value, "no") || !strcasecmp(value, "off"))
        return false;
    return fallback;
}

static int env_dimension(const char *name, int fallback)
{
    long parsed;

    if (!getenv(name) || !parse_long(getenv(name), &parsed) || parsed < 1)
        return fallback;
    if (parsed > MAX_DIMENSION)
        parsed = MAX_DIMENSION;
    return (int)parsed;
}

static int clamp_dimension(int value)
{
    if (value < 1)
        return 1;
    if (value > MAX_DIMENSION)
        return MAX_DIMENSION;
    return value;
}

static const char *state_name(uint32_t state)
{
    switch (state) {
    case XDG_TOPLEVEL_STATE_MAXIMIZED:
        return "maximized";
    case XDG_TOPLEVEL_STATE_FULLSCREEN:
        return "fullscreen";
    case XDG_TOPLEVEL_STATE_RESIZING:
        return "resizing";
    case XDG_TOPLEVEL_STATE_ACTIVATED:
        return "activated";
    case 5:
        return "tiled_left";
    case 6:
        return "tiled_right";
    case 7:
        return "tiled_top";
    case 8:
        return "tiled_bottom";
    case 9:
        return "suspended";
    case 10:
        return "constrained_left";
    case 11:
        return "constrained_right";
    case 12:
        return "constrained_top";
    case 13:
        return "constrained_bottom";
    default:
        return "unknown";
    }
}

static const char *decoration_mode_name(uint32_t mode)
{
    switch (mode) {
    case ZXDG_TOPLEVEL_DECORATION_V1_MODE_CLIENT_SIDE:
        return "client";
    case ZXDG_TOPLEVEL_DECORATION_V1_MODE_SERVER_SIDE:
        return "server";
    default:
        return "invalid";
    }
}

static const char *button_name(uint32_t button)
{
    switch (button) {
    case BTN_LEFT:
        return "left";
    case BTN_RIGHT:
        return "right";
    case BTN_MIDDLE:
        return "middle";
    case BTN_SIDE:
        return "side";
    case BTN_EXTRA:
        return "extra";
    case BTN_FORWARD:
        return "forward";
    case BTN_BACK:
        return "back";
    case BTN_TASK:
        return "task";
    default:
        return "other";
    }
}

/* ------------------------------------------------------------------ */
/* Shared-memory buffers                                              */
/* ------------------------------------------------------------------ */

static int create_anon_file(size_t size)
{
    static unsigned int counter;
    int fd;
    char path[128];

    fd = memfd_create("ssd-frame-probe", MFD_CLOEXEC);
    if (fd < 0) {
        snprintf(path, sizeof(path), "/dev/shm/ssd-frame-probe-%ld-%u",
                 (long)getpid(), counter++);
        fd = open(path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
        if (fd < 0)
            return -1;
        unlink(path);
    }

    if (ftruncate(fd, (off_t)size) < 0) {
        close(fd);
        return -1;
    }

    return fd;
}

static void fill_rect(uint8_t *data, int stride, int width, int height,
                      int x, int y, int rect_width, int rect_height,
                      uint32_t rgb)
{
    int row;
    int column;

    if (x < 0) {
        rect_width += x;
        x = 0;
    }
    if (y < 0) {
        rect_height += y;
        y = 0;
    }
    if (x + rect_width > width)
        rect_width = width - x;
    if (y + rect_height > height)
        rect_height = height - y;
    if (rect_width <= 0 || rect_height <= 0)
        return;

    for (row = y; row < y + rect_height; row++) {
        uint8_t *pixel = data + (size_t)row * (size_t)stride + (size_t)x * 4;

        for (column = 0; column < rect_width; column++) {
            pixel[0] = (uint8_t)(rgb & 0xff);
            pixel[1] = (uint8_t)((rgb >> 8) & 0xff);
            pixel[2] = (uint8_t)((rgb >> 16) & 0xff);
            pixel[3] = 0xff;
            pixel += 4;
        }
    }
}

static void paint_pattern(uint8_t *data, int width, int height, int stride)
{
    int half_width = width / 2;
    int half_height = height / 2;
    int border = width < 32 || height < 32 ? 1 : 8;
    int cross = width < 96 || height < 96 ? 2 : 4;
    int cross_x;
    int cross_y;

    fill_rect(data, stride, width, height, 0, 0, half_width, half_height,
              COLOR_RED);
    fill_rect(data, stride, width, height, half_width, 0, width - half_width,
              half_height, COLOR_GREEN);
    fill_rect(data, stride, width, height, 0, half_height, half_width,
              height - half_height, COLOR_BLUE);
    fill_rect(data, stride, width, height, half_width, half_height,
              width - half_width, height - half_height, COLOR_YELLOW);

    /* Dark border and a white cross make orientation and clipping obvious. */
    fill_rect(data, stride, width, height, 0, 0, width, border, COLOR_BORDER);
    fill_rect(data, stride, width, height, 0, height - border, width, border,
              COLOR_BORDER);
    fill_rect(data, stride, width, height, 0, 0, border, height, COLOR_BORDER);
    fill_rect(data, stride, width, height, width - border, 0, border, height,
              COLOR_BORDER);

    cross_x = width / 2 - cross / 2;
    cross_y = height / 2 - cross / 2;
    fill_rect(data, stride, width, height, cross_x, 0, cross, height,
              COLOR_CROSS);
    fill_rect(data, stride, width, height, 0, cross_y, width, cross,
              COLOR_CROSS);
}

/*
 * Draw a client-side titlebar and resize edges so the GTK-side CSD frame can
 * be exercised without a toolkit.  The titlebar is 36 px tall; the outer 10 px
 * of the window are resize grips.
 */
static void paint_csd_chrome(uint8_t *data, int width, int height, int stride)
{
    int titlebar = height < 80 ? 12 : 36;
    int grip = width < 32 || height < 32 ? 2 : 10;
    int i;

    fill_rect(data, stride, width, height, 0, 0, width, titlebar, 0x24262bu);
    fill_rect(data, stride, width, height, 0, titlebar - 1, width, 1,
              0x4a4d56u);

    /* Three fake window buttons on the right. */
    for (i = 0; i < 3; i++) {
        int cx = width - 18 - i * 22;
        int cy = titlebar / 2;
        int radius = 5;
        int y;
        for (y = -radius; y <= radius; y++) {
            int x;
            for (x = -radius; x <= radius; x++) {
                if (x * x + y * y > radius * radius)
                    continue;
                if (cx + x < 0 || cx + x >= width || cy + y < 0 ||
                    cy + y >= height)
                    continue;
                fill_rect(data, stride, width, height, cx + x, cy + y, 1, 1,
                          i == 0 ? 0xeb4034u : 0x8a8d96u);
            }
        }
    }

    /* Edge-coloured grips make the resize hit regions visible in captures. */
    fill_rect(data, stride, width, height, 0, 0, grip, height, 0x3a5f8au);
    fill_rect(data, stride, width, height, width - grip, 0, grip, height,
              0x3a5f8au);
    fill_rect(data, stride, width, height, 0, height - grip, width, grip,
              0x3a5f8au);
}

static void destroy_buffer(struct probe *probe, struct shm_buffer *buffer)
{
    struct shm_buffer **cursor = &probe->buffers;

    while (*cursor && *cursor != buffer)
        cursor = &(*cursor)->next;
    if (*cursor)
        *cursor = buffer->next;

    if (probe->current_buffer == buffer)
        probe->current_buffer = NULL;

    if (buffer->wl)
        wl_buffer_destroy(buffer->wl);
    if (buffer->data)
        munmap(buffer->data, buffer->size);
    free(buffer);
}

static void buffer_handle_release(void *data, struct wl_buffer *wl_buffer)
{
    struct shm_buffer *buffer = data;

    UNUSED(wl_buffer);
    buffer->busy = false;
    if (!buffer->current)
        destroy_buffer(buffer->probe, buffer);
}

static const struct wl_buffer_listener buffer_listener = {
    .release = buffer_handle_release,
};

static struct shm_buffer *create_buffer(struct probe *probe, int width,
                                        int height, bool csd_chrome)
{
    struct shm_buffer *buffer;
    struct wl_shm_pool *pool;
    size_t size;
    int stride;
    int fd;
    void *data;

    width = clamp_dimension(width);
    height = clamp_dimension(height);
    stride = width * 4;
    size = (size_t)stride * (size_t)height;

    fd = create_anon_file(size);
    if (fd < 0) {
        snprintf(probe->error_detail, sizeof(probe->error_detail),
                 "create shm file: %s", strerror(errno));
        return NULL;
    }

    data = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (data == MAP_FAILED) {
        snprintf(probe->error_detail, sizeof(probe->error_detail),
                 "mmap shm buffer: %s", strerror(errno));
        close(fd);
        return NULL;
    }

    pool = wl_shm_create_pool(probe->shm, fd, (int32_t)size);
    if (!pool) {
        snprintf(probe->error_detail, sizeof(probe->error_detail),
                 "wl_shm_create_pool failed");
        munmap(data, size);
        close(fd);
        return NULL;
    }

    buffer = calloc(1, sizeof(*buffer));
    if (!buffer) {
        snprintf(probe->error_detail, sizeof(probe->error_detail),
                 "out of memory");
        wl_shm_pool_destroy(pool);
        munmap(data, size);
        close(fd);
        return NULL;
    }

    buffer->wl = wl_shm_pool_create_buffer(pool, 0, width, height, stride,
                                           WL_SHM_FORMAT_ARGB8888);
    wl_shm_pool_destroy(pool);
    close(fd);

    if (!buffer->wl) {
        snprintf(probe->error_detail, sizeof(probe->error_detail),
                 "wl_shm_pool_create_buffer failed");
        munmap(data, size);
        free(buffer);
        return NULL;
    }

    buffer->probe = probe;
    buffer->data = data;
    buffer->size = size;
    buffer->width = width;
    buffer->height = height;
    buffer->stride = stride;
    buffer->busy = true;

    paint_pattern(buffer->data, width, height, stride);
    if (csd_chrome)
        paint_csd_chrome(buffer->data, width, height, stride);

    wl_buffer_add_listener(buffer->wl, &buffer_listener, buffer);
    buffer->next = probe->buffers;
    probe->buffers = buffer;
    return buffer;
}

static void set_current_buffer(struct probe *probe,
                               struct shm_buffer *buffer)
{
    struct shm_buffer *old = probe->current_buffer;

    probe->current_buffer = buffer;
    buffer->current = true;
    if (old && old != buffer) {
        old->current = false;
        if (!old->busy)
            destroy_buffer(probe, old);
    }
}

static void frame_handle_done(void *data, struct wl_callback *callback,
                              uint32_t callback_time);
static void request_presentation_feedback(struct probe *probe);

static const struct wl_callback_listener frame_listener = {
    .done = frame_handle_done,
};

static void request_frame(struct probe *probe)
{
    if (probe->frame_cb || !probe->surface)
        return;

    probe->frame_cb = wl_surface_frame(probe->surface);
    wl_callback_add_listener(probe->frame_cb, &frame_listener, probe);
}

/*
 * Commit the surface with the current buffer when it is safe.  On xdg
 * decoration version 1 the first buffer must not be attached before the
 * decoration configure event, so an empty commit acknowledges the xdg
 * configure and the decoration callback attaches the buffer afterwards.
 */
static void commit_surface(struct probe *probe)
{
    if (!probe->surface)
        return;

    if (probe->current_buffer && probe->decoration_configured) {
        wl_surface_attach(probe->surface, probe->current_buffer->wl, 0, 0);
        int damage_x = 0, damage_y = 0;
        int damage_w = probe->current_buffer->width;
        int damage_h = probe->current_buffer->height;
        if (probe->partial_damage && probe->frames > 2 &&
            probe->buffer_attached) {
            damage_w = damage_w < 64 ? damage_w : 64;
            damage_h = damage_h < 64 ? damage_h : 64;
            damage_x = (probe->current_buffer->width - damage_w) / 2;
            damage_y = (probe->current_buffer->height - damage_h) / 2;
        }
        wl_surface_damage(probe->surface, damage_x, damage_y, damage_w,
                          damage_h);
        probe->buffer_attached = true;
    }

    request_frame(probe);
    if (probe->latency_max > 0 && !probe->latency_pending) {
        probe->latency_pending = true;
        probe->latency_commit_us = monotonic_us();
        request_presentation_feedback(probe);
    }
    wl_surface_commit(probe->surface);
}

static void frame_handle_done(void *data, struct wl_callback *callback,
                              uint32_t callback_time)
{
    struct probe *probe = data;

    UNUSED(callback_time);

    if (probe->frame_cb == callback)
        probe->frame_cb = NULL;
    wl_callback_destroy(callback);

    if (!probe->running)
        return;

    probe->frames++;
    if (probe->max_frames > 0 && probe->frames >= probe->max_frames) {
        request_exit(probe, "max_frames", 0);
        return;
    }

    commit_surface(probe);
}

/* ------------------------------------------------------------------ */
/* Keyboard helpers                                                   */
/* ------------------------------------------------------------------ */

static void format_modifiers(const struct probe *probe, char *text, size_t size)
{
    static const struct {
        const char *label;
        const char *name;
    } modifiers[] = {
        { "Shift", XKB_MOD_NAME_SHIFT },
        { "Ctrl", XKB_MOD_NAME_CTRL },
        { "Alt", XKB_MOD_NAME_ALT },
        { "Super", XKB_MOD_NAME_LOGO },
        { "Caps", XKB_MOD_NAME_CAPS },
        { "Num", XKB_MOD_NAME_NUM },
    };
    size_t used = 0;
    size_t index;

    text[0] = '\0';
    if (!probe->xkb_state)
        return;

    for (index = 0; index < sizeof(modifiers) / sizeof(modifiers[0]); index++) {
        if (xkb_state_mod_name_is_active(probe->xkb_state, modifiers[index].name,
                                         XKB_STATE_MODS_EFFECTIVE) <= 0)
            continue;
        if (used < size)
            used += (size_t)snprintf(text + used, size - used, "%s%s",
                                     used ? "+" : "", modifiers[index].label);
    }
}

/* ------------------------------------------------------------------ */
/* Wayland event handlers                                             */
/* ------------------------------------------------------------------ */

static const struct org_kde_kwin_server_decoration_manager_listener
    kde_manager_listener;

static uint32_t cursor_shape_value(const char *name)
{
    static const struct {
        const char *name;
        uint32_t value;
    } shapes[] = {
        {"default", 1},      {"context_menu", 2}, {"help", 3},
        {"pointer", 4},      {"progress", 5},     {"wait", 6},
        {"cell", 7},         {"crosshair", 8},    {"text", 9},
        {"vertical_text", 10}, {"alias", 11},     {"copy", 12},
        {"move", 13},        {"no_drop", 14},     {"not_allowed", 15},
        {"grab", 16},        {"grabbing", 17},    {"e_resize", 18},
        {"n_resize", 19},    {"ne_resize", 20},   {"nw_resize", 21},
        {"s_resize", 22},    {"se_resize", 23},   {"sw_resize", 24},
        {"w_resize", 25},    {"ew_resize", 26},   {"ns_resize", 27},
        {"nesw_resize", 28}, {"nwse_resize", 29}, {"col_resize", 30},
        {"row_resize", 31},  {"all_scroll", 32},  {"zoom_in", 33},
        {"zoom_out", 34},
    };
    size_t index;
    char *end = NULL;
    unsigned long numeric;

    for (index = 0; index < sizeof(shapes) / sizeof(shapes[0]); index++) {
        if (!strcmp(name, shapes[index].name))
            return shapes[index].value;
    }
    numeric = strtoul(name, &end, 10);
    if (end && *end == '\0' && numeric >= 1 && numeric <= 34)
        return (uint32_t)numeric;
    return 0;
}

static void presentation_feedback_sync_output(
    void *data, struct wp_presentation_feedback *feedback,
    struct wl_output *output)
{
    struct probe *probe = data;

    UNUSED(feedback);
    UNUSED(output);
    log_event(probe, "presentation_sync_output", "");
}

static void presentation_feedback_presented(
    void *data, struct wp_presentation_feedback *feedback, uint32_t tv_sec_hi,
    uint32_t tv_sec_lo, uint32_t tv_nsec, uint32_t refresh, uint32_t seq_hi,
    uint32_t seq_lo, uint32_t flags)
{
    struct probe *probe = data;

    UNUSED(feedback);
    probe->presentation_feedback = NULL;
    probe->presentation_requested = false;
    log_begin(probe, "presentation_presented");
    log_uint(probe, "tv_sec_hi", tv_sec_hi);
    log_uint(probe, "tv_sec_lo", tv_sec_lo);
    log_uint(probe, "tv_nsec", tv_nsec);
    log_uint(probe, "refresh", refresh);
    log_uint(probe, "seq_hi", seq_hi);
    log_uint(probe, "seq_lo", seq_lo);
    log_uint(probe, "flags", flags);
    log_finish(probe);

    if (probe->latency_max > 0 && probe->latency_pending) {
        unsigned long presented_us =
            ((unsigned long)tv_sec_hi << 32 | (unsigned long)tv_sec_lo) *
                1000000UL +
            (unsigned long)tv_nsec / 1000UL;
        long delta_us = (long)(presented_us - probe->latency_commit_us);

        probe->latency_pending = false;
        log_begin(probe, "latency");
        log_uint(probe, "commit_us", probe->latency_commit_us);
        log_uint(probe, "presented_us", presented_us);
        log_int(probe, "latency_us", delta_us);
        log_uint(probe, "refresh_us", (unsigned long)refresh / 1000UL);
        log_finish(probe);
        if (++probe->latency_done >= probe->latency_max)
            request_exit(probe, "latency", 0);
    }
}

static void presentation_feedback_discarded(
    void *data, struct wp_presentation_feedback *feedback)
{
    struct probe *probe = data;

    UNUSED(feedback);
    probe->presentation_feedback = NULL;
    probe->presentation_requested = false;
    probe->latency_pending = false;
    log_event(probe, "presentation_discarded", "");
}

static const struct wp_presentation_feedback_listener
    presentation_feedback_listener = {
        .sync_output = presentation_feedback_sync_output,
        .presented = presentation_feedback_presented,
        .discarded = presentation_feedback_discarded,
};

static void request_presentation_feedback(struct probe *probe)
{
    if (!probe->presentation || !probe->surface ||
        probe->presentation_requested)
        return;

    probe->presentation_feedback =
        wp_presentation_feedback(probe->presentation, probe->surface);
    if (!probe->presentation_feedback)
        return;
    wp_presentation_feedback_add_listener(
        probe->presentation_feedback, &presentation_feedback_listener, probe);
    probe->presentation_requested = true;
}

static void xdg_output_handle_logical_position(
    void *data, struct zxdg_output_v1 *xdg_output, int32_t x, int32_t y)
{
    struct probe *probe = data;

    UNUSED(xdg_output);
    log_begin(probe, "xdg_output_logical_position");
    log_int(probe, "x", x);
    log_int(probe, "y", y);
    log_finish(probe);
}

static void xdg_output_handle_logical_size(
    void *data, struct zxdg_output_v1 *xdg_output, int32_t width,
    int32_t height)
{
    struct probe *probe = data;

    UNUSED(xdg_output);
    log_begin(probe, "xdg_output_logical_size");
    log_int(probe, "width", width);
    log_int(probe, "height", height);
    log_finish(probe);
}

static void xdg_output_handle_done(void *data,
                                   struct zxdg_output_v1 *xdg_output)
{
    struct probe *probe = data;

    UNUSED(xdg_output);
    probe->xdg_output_done = true;
    log_event(probe, "xdg_output_done", "");
}

static void xdg_output_handle_name(void *data,
                                   struct zxdg_output_v1 *xdg_output,
                                   const char *name)
{
    struct probe *probe = data;

    UNUSED(xdg_output);
    log_begin(probe, "xdg_output_name");
    log_string(probe, "name", name);
    log_finish(probe);
}

static void xdg_output_handle_description(
    void *data, struct zxdg_output_v1 *xdg_output, const char *description)
{
    struct probe *probe = data;

    UNUSED(xdg_output);
    log_begin(probe, "xdg_output_description");
    log_string(probe, "description", description);
    log_finish(probe);
}

static const struct zxdg_output_v1_listener xdg_output_listener = {
    .logical_position = xdg_output_handle_logical_position,
    .logical_size = xdg_output_handle_logical_size,
    .done = xdg_output_handle_done,
    .name = xdg_output_handle_name,
    .description = xdg_output_handle_description,
};

static void create_xdg_output(struct probe *probe)
{
    if (!probe->xdg_output_manager || !probe->output || probe->xdg_output)
        return;
    probe->xdg_output =
        zxdg_output_manager_v1_get_xdg_output(probe->xdg_output_manager,
                                              probe->output);
    if (probe->xdg_output)
        zxdg_output_v1_add_listener(probe->xdg_output, &xdg_output_listener,
                                    probe);
}

static void registry_handle_global(void *data, struct wl_registry *registry,
                                   uint32_t name, const char *interface,
                                   uint32_t version)
{
    struct probe *probe = data;

    if (probe->marker_global && !strcmp(interface, probe->marker_global))
        probe->marker_seen = true;

    if (!strcmp(interface, wl_compositor_interface.name)) {
        if (!probe->compositor)
            probe->compositor = wl_registry_bind(registry, name,
                                                 &wl_compositor_interface, 1);
    } else if (!strcmp(interface, wl_shm_interface.name)) {
        if (!probe->shm)
            probe->shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
    } else if (!strcmp(interface, wp_color_manager_v1_interface.name)) {
        if (probe->bind_color_manager && !probe->color_manager) {
            uint32_t bind_version = version < 2 ? version : 2;
            probe->color_manager =
                wl_registry_bind(registry, name, &wp_color_manager_v1_interface,
                                 bind_version);
        }
    } else if (!strcmp(interface, wp_commit_timing_manager_v1_interface.name)) {
        if (probe->bind_commit_timing && !probe->commit_timing_manager)
            probe->commit_timing_manager =
                wl_registry_bind(registry, name,
                                 &wp_commit_timing_manager_v1_interface, 1);
    } else if (!strcmp(interface, zwp_text_input_manager_v3_interface.name)) {
        if (probe->text_input_enabled && !probe->text_input_manager) {
            uint32_t bind_version = 1;

            if (probe->text_input_v2 && version >= 2)
                bind_version = 2;
            probe->text_input_manager_version = bind_version;
            probe->text_input_manager =
                wl_registry_bind(registry, name,
                                 &zwp_text_input_manager_v3_interface,
                                 bind_version);
        }
    } else if (!strcmp(interface, zwp_tablet_manager_v2_interface.name)) {
        if (probe->tablet_enabled && !probe->tablet_manager)
            probe->tablet_manager =
                wl_registry_bind(registry, name,
                                 &zwp_tablet_manager_v2_interface, 1);
    } else if (!strcmp(interface, wl_data_device_manager_interface.name)) {
        if (probe->dnd && !probe->data_device_manager) {
            uint32_t bind_version = version < 3 ? version : 3;
            probe->data_device_manager =
                wl_registry_bind(registry, name,
                                 &wl_data_device_manager_interface, bind_version);
        }
    } else if (!strcmp(interface, xdg_toplevel_drag_manager_v1_interface.name)) {
        if (probe->toplevel_drag_enabled && !probe->toplevel_drag_manager)
            probe->toplevel_drag_manager =
                wl_registry_bind(registry, name,
                                 &xdg_toplevel_drag_manager_v1_interface, 1);
    } else if (!strcmp(interface, xdg_session_manager_v1_interface.name)) {
        if (probe->session_enabled && !probe->session_manager)
            probe->session_manager =
                wl_registry_bind(registry, name,
                                 &xdg_session_manager_v1_interface, 1);
    } else if (!strcmp(interface, xdg_wm_base_interface.name)) {
        if (!probe->wm_base)
            probe->wm_base = wl_registry_bind(registry, name,
                                              &xdg_wm_base_interface, 1);
    } else if (!strcmp(interface, zxdg_decoration_manager_v1_interface.name)) {
        if (!probe->decoration_manager) {
            uint32_t bind_version = version < 2 ? version : 2;
            probe->decoration_manager =
                wl_registry_bind(registry, name,
                                 &zxdg_decoration_manager_v1_interface,
                                 bind_version);
        }
    } else if (!strcmp(interface, org_kde_kwin_server_decoration_manager_interface.name)) {
        if (!probe->kde_decoration_manager) {
            probe->kde_decoration_manager =
                wl_registry_bind(registry, name,
                                 &org_kde_kwin_server_decoration_manager_interface, 1);
            org_kde_kwin_server_decoration_manager_add_listener(
                probe->kde_decoration_manager, &kde_manager_listener, probe);
        }
    } else if (!strcmp(interface, wp_cursor_shape_manager_v1_interface.name)) {
        if (!probe->cursor_shape_manager)
            probe->cursor_shape_manager =
                wl_registry_bind(registry, name,
                                 &wp_cursor_shape_manager_v1_interface, 1);
    } else if (!strcmp(interface, wp_presentation_interface.name)) {
        if (!probe->presentation) {
            uint32_t bind_version = version < 2 ? version : 2;
            probe->presentation =
                wl_registry_bind(registry, name, &wp_presentation_interface,
                                 bind_version);
        }
    } else if (!strcmp(interface, zxdg_output_manager_v1_interface.name)) {
        if (!probe->xdg_output_manager) {
            uint32_t bind_version = version < 3 ? version : 3;
            probe->xdg_output_manager =
                wl_registry_bind(registry, name,
                                 &zxdg_output_manager_v1_interface,
                                 bind_version);
        }
    } else if (!strcmp(interface, wl_seat_interface.name)) {
        if (!probe->seat)
            probe->seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
    } else if (!strcmp(interface, wl_output_interface.name)) {
        probe->output_count++;
        if (!probe->output) {
            uint32_t bind_version = version < 4 ? version : 4;
            probe->output = wl_registry_bind(registry, name,
                                             &wl_output_interface,
                                             bind_version);
        }
    }
}

static void registry_handle_global_remove(void *data, struct wl_registry *registry,
                                          uint32_t name)
{
    UNUSED(data);
    UNUSED(registry);
    UNUSED(name);
}

static const struct wl_registry_listener registry_listener = {
    .global = registry_handle_global,
    .global_remove = registry_handle_global_remove,
};

static void aux_registry_handle_global(void *data, struct wl_registry *registry,
                                       uint32_t name, const char *interface,
                                       uint32_t version)
{
    UNUSED(data);
    UNUSED(registry);
    UNUSED(name);
    UNUSED(interface);
    UNUSED(version);
}

static void aux_registry_handle_global_remove(void *data,
                                              struct wl_registry *registry,
                                              uint32_t name)
{
    UNUSED(data);
    UNUSED(registry);
    UNUSED(name);
}

/* An idle auxiliary connection: it enumerates globals but creates no surface. */
static const struct wl_registry_listener aux_registry_listener = {
    .global = aux_registry_handle_global,
    .global_remove = aux_registry_handle_global_remove,
};

static void wm_base_handle_ping(void *data, struct xdg_wm_base *wm_base,
                                uint32_t serial)
{
    UNUSED(data);

    xdg_wm_base_pong(wm_base, serial);
}

static const struct xdg_wm_base_listener wm_base_listener = {
    .ping = wm_base_handle_ping,
};

static void toplevel_handle_configure(void *data, struct xdg_toplevel *toplevel,
                                      int32_t width, int32_t height,
                                      struct wl_array *states)
{
    struct probe *probe = data;
    uint32_t *state;

    UNUSED(toplevel);

    probe->pending_width = width;
    probe->pending_height = height;
    probe->pending_state_count = 0;

    wl_array_for_each(state, states) {
        if (probe->pending_state_count >= MAX_PENDING_STATES)
            break;
        probe->pending_states[probe->pending_state_count++] = *state;
    }
}

static void toplevel_handle_close(void *data, struct xdg_toplevel *toplevel)
{
    struct probe *probe = data;

    UNUSED(toplevel);

    log_event(probe, "close", "");
    if (probe->exit_on == EXIT_ON_CLOSE)
        request_exit(probe, "close", 0);
}

static const struct xdg_toplevel_listener toplevel_listener = {
    .configure = toplevel_handle_configure,
    .close = toplevel_handle_close,
};

/* ------------------------------------------------------------------ */
/* Optional popup                                                     */
/* ------------------------------------------------------------------ */

static void popup_xdg_surface_handle_configure(void *data,
                                               struct xdg_surface *xdg_surface,
                                               uint32_t serial)
{
    struct probe *probe = data;

    xdg_surface_ack_configure(xdg_surface, serial);

    if (!probe->popup_buffer)
        probe->popup_buffer = create_buffer(probe, 240, 140, false);

    if (probe->popup_buffer) {
        wl_surface_attach(probe->popup_surface, probe->popup_buffer->wl, 0, 0);
        wl_surface_damage(probe->popup_surface, 0, 0, 240, 140);
    }
    wl_surface_commit(probe->popup_surface);

    probe->popup_configured = true;
    log_event(probe, "popup_configure", ",\"serial\":%u", serial);
}

static const struct xdg_surface_listener popup_xdg_surface_listener = {
    .configure = popup_xdg_surface_handle_configure,
};

static void popup_handle_configure(void *data, struct xdg_popup *popup,
                                   int32_t x, int32_t y, int32_t width,
                                   int32_t height)
{
    struct probe *probe = data;

    UNUSED(popup);

    log_event(probe, "popup_configure_event",
              ",\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d", x, y, width,
              height);
}

static void popup_handle_popup_done(void *data, struct xdg_popup *popup)
{
    struct probe *probe = data;

    UNUSED(popup);

    log_event(probe, "popup_done", "");
}

static const struct xdg_popup_listener popup_listener = {
    .configure = popup_handle_configure,
    .popup_done = popup_handle_popup_done,
};

static void create_popup(struct probe *probe)
{
    struct xdg_positioner *positioner;
    int anchor_x = 32;
    int anchor_y = 32;

    if (!probe->popup || probe->popup_sent)
        return;
    probe->popup_sent = true;

    /* Optional edge case: place the popup near the bottom-right corner so
     * part of it lies outside the toplevel. The frame must show it in a host
     * popup surface instead of clipping it to the content buffer. */
    if (env_flag("SSD_FRAME_PROBE_POPUP_EDGE", false)) {
        anchor_x = probe->width - 80;
        anchor_y = probe->height - 60;
    }

    positioner = xdg_wm_base_create_positioner(probe->wm_base);
    if (!positioner)
        return;
    xdg_positioner_set_size(positioner, 240, 140);
    xdg_positioner_set_anchor_rect(positioner, anchor_x, anchor_y, 1, 1);
    xdg_positioner_set_anchor(positioner,
                              XDG_POSITIONER_ANCHOR_BOTTOM_RIGHT);
    xdg_positioner_set_gravity(positioner,
                               XDG_POSITIONER_GRAVITY_BOTTOM_RIGHT);
    xdg_positioner_set_constraint_adjustment(
        positioner, XDG_POSITIONER_CONSTRAINT_ADJUSTMENT_SLIDE_X |
                        XDG_POSITIONER_CONSTRAINT_ADJUSTMENT_SLIDE_Y);

    probe->popup_surface = wl_compositor_create_surface(probe->compositor);
    probe->popup_xdg_surface =
        xdg_wm_base_get_xdg_surface(probe->wm_base, probe->popup_surface);
    xdg_surface_add_listener(probe->popup_xdg_surface,
                             &popup_xdg_surface_listener, probe);
    probe->popup_object =
        xdg_surface_get_popup(probe->popup_xdg_surface, probe->xdg_surface,
                              positioner);
    xdg_popup_add_listener(probe->popup_object, &popup_listener, probe);
    xdg_positioner_destroy(positioner);

    wl_surface_commit(probe->popup_surface);
    log_event(probe, "popup_create", ",\"width\":240,\"height\":140");
}

static void xdg_surface_handle_configure(void *data,
                                         struct xdg_surface *xdg_surface,
                                         uint32_t serial)
{
    struct probe *probe = data;
    int requested_width;
    int requested_height;
    int applied_width;
    int applied_height;
    bool resized = false;
    size_t index;

    requested_width = probe->pending_width > 0
                          ? probe->pending_width
                          : (probe->current_buffer ? probe->current_buffer->width
                                                   : probe->width);
    requested_height = probe->pending_height > 0
                           ? probe->pending_height
                           : (probe->current_buffer ? probe->current_buffer->height
                                                    : probe->height);
    requested_width = clamp_dimension(requested_width);
    requested_height = clamp_dimension(requested_height);

    if (!probe->current_buffer ||
        (probe->resize_on_configure &&
         (requested_width != probe->current_buffer->width ||
          requested_height != probe->current_buffer->height))) {
        struct shm_buffer *buffer =
            create_buffer(probe, requested_width, requested_height, probe->csd);

        if (!buffer) {
            request_exit(probe, "buffer_error", 1);
            return;
        }
        set_current_buffer(probe, buffer);
        probe->buffer_attached = false;
        resized = true;
    }

    applied_width = probe->current_buffer->width;
    applied_height = probe->current_buffer->height;
    probe->width = applied_width;
    probe->height = applied_height;

    xdg_surface_ack_configure(xdg_surface, serial);
    xdg_surface_set_window_geometry(xdg_surface, 0, 0, applied_width,
                                    applied_height);

    log_begin(probe, "window_geometry");
    log_int(probe, "x", 0);
    log_int(probe, "y", 0);
    log_int(probe, "width", applied_width);
    log_int(probe, "height", applied_height);
    log_uint(probe, "configure_serial", serial);
    log_finish(probe);

    commit_surface(probe);

    probe->configure_count++;
    probe->configured = true;

    log_begin(probe, "configure");
    log_int(probe, "width", requested_width);
    log_int(probe, "height", requested_height);
    log_int(probe, "configured_width", probe->pending_width);
    log_int(probe, "configured_height", probe->pending_height);
    log_int(probe, "applied_width", applied_width);
    log_int(probe, "applied_height", applied_height);
    log_uint(probe, "serial", serial);
    log_bool(probe, "resized", resized);
    log_bool(probe, "acked", true);
    log_bool(probe, "committed", true);
    log_bool(probe, "buffer_attached", probe->buffer_attached);
    fputs(",\"states\":[", probe->log);
    for (index = 0; index < probe->pending_state_count; index++) {
        if (index)
            fputc(',', probe->log);
        fprintf(probe->log, "\"%s\"",
                state_name(probe->pending_states[index]));
    }
    fputc(']', probe->log);
    log_finish(probe);

    probe->pending_width = 0;
    probe->pending_height = 0;
    probe->pending_state_count = 0;

    create_popup(probe);
}

static const struct xdg_surface_listener xdg_surface_listener = {
    .configure = xdg_surface_handle_configure,
};

static void decoration_handle_configure(
    void *data, struct zxdg_toplevel_decoration_v1 *decoration, uint32_t mode)
{
    struct probe *probe = data;

    UNUSED(decoration);

    probe->decoration_configured = true;

    log_begin(probe, "decoration_configure");
    log_string(probe, "mode", decoration_mode_name(mode));
    log_uint(probe, "mode_value", mode);
    log_string(probe, "requested", probe->decoration_name);
    log_string(probe, "source", "zxdg_toplevel_decoration_v1");
    log_finish(probe);

    if (probe->configured && probe->current_buffer && !probe->buffer_attached)
        commit_surface(probe);
}

static const struct zxdg_toplevel_decoration_v1_listener decoration_listener = {
    .configure = decoration_handle_configure,
};

static void kde_manager_handle_default_mode(
    void *data, struct org_kde_kwin_server_decoration_manager *manager,
    uint32_t mode)
{
    UNUSED(data);
    UNUSED(manager);
    UNUSED(mode);
}

static const struct org_kde_kwin_server_decoration_manager_listener
    kde_manager_listener = {
        .default_mode = kde_manager_handle_default_mode,
};

static void kde_decoration_handle_mode(
    void *data, struct org_kde_kwin_server_decoration *decoration, uint32_t mode)
{
    struct probe *probe = data;

    UNUSED(decoration);
    probe->decoration_configured = true;
    log_begin(probe, "kde_decoration_mode");
    log_string(probe, "mode", decoration_mode_name(mode));
    log_uint(probe, "mode_value", mode);
    log_finish(probe);
}

static const struct org_kde_kwin_server_decoration_listener
    kde_decoration_listener = {
        .mode = kde_decoration_handle_mode,
};

static void surface_handle_enter(void *data, struct wl_surface *surface,
                                 struct wl_output *output)
{
    UNUSED(data);
    UNUSED(surface);
    UNUSED(output);
}

static void surface_handle_leave(void *data, struct wl_surface *surface,
                                 struct wl_output *output)
{
    UNUSED(data);
    UNUSED(surface);
    UNUSED(output);
}

static const struct wl_surface_listener surface_listener = {
    .enter = surface_handle_enter,
    .leave = surface_handle_leave,
};

static void shm_handle_format(void *data, struct wl_shm *shm, uint32_t format)
{
    struct probe *probe = data;

    UNUSED(shm);

    if (format == WL_SHM_FORMAT_ARGB8888)
        probe->argb8888 = true;
}

static const struct wl_shm_listener shm_listener = {
    .format = shm_handle_format,
};

static void output_handle_geometry(void *data, struct wl_output *output,
                                   int32_t x, int32_t y, int32_t physical_width,
                                   int32_t physical_height, int32_t subpixel,
                                   const char *make, const char *model,
                                   int32_t transform)
{
    UNUSED(data);
    UNUSED(output);
    UNUSED(x);
    UNUSED(y);
    UNUSED(physical_width);
    UNUSED(physical_height);
    UNUSED(subpixel);
    UNUSED(make);
    UNUSED(model);
    UNUSED(transform);
}

static void output_handle_mode(void *data, struct wl_output *output,
                               uint32_t flags, int32_t width, int32_t height,
                               int32_t refresh)
{
    UNUSED(data);
    UNUSED(output);
    UNUSED(flags);
    UNUSED(width);
    UNUSED(height);
    UNUSED(refresh);
}

static void output_handle_scale(void *data, struct wl_output *output,
                                int32_t factor)
{
    UNUSED(data);
    UNUSED(output);
    UNUSED(factor);
}

static void output_handle_done(void *data, struct wl_output *output)
{
    UNUSED(data);
    UNUSED(output);
}

static void output_handle_name(void *data, struct wl_output *output,
                               const char *name)
{
    UNUSED(data);
    UNUSED(output);
    UNUSED(name);
}

static void output_handle_description(void *data, struct wl_output *output,
                                      const char *description)
{
    UNUSED(data);
    UNUSED(output);
    UNUSED(description);
}

static const struct wl_output_listener output_listener = {
    .geometry = output_handle_geometry,
    .mode = output_handle_mode,
    .scale = output_handle_scale,
    .done = output_handle_done,
    .name = output_handle_name,
    .description = output_handle_description,
};

/* ------------------------------------------------------------------ */
/* Pointer                                                            */
/* ------------------------------------------------------------------ */

static void start_toplevel_drag(struct probe *probe);
static void start_dnd_source(struct probe *probe);

static void pointer_handle_enter(void *data, struct wl_pointer *pointer,
                                 uint32_t serial, struct wl_surface *surface,
                                 wl_fixed_t surface_x, wl_fixed_t surface_y)
{
    struct probe *probe = data;

    UNUSED(pointer);

    probe->pointer_surface = surface;
    probe->pointer_x = wl_fixed_to_double(surface_x);
    probe->pointer_y = wl_fixed_to_double(surface_y);

    log_begin(probe, "pointer_enter");
    log_uint(probe, "serial", serial);
    log_double(probe, "x", probe->pointer_x);
    log_double(probe, "y", probe->pointer_y);
    log_finish(probe);

    if (probe->cursor_shape && probe->cursor_shape_manager && probe->pointer) {
        uint32_t shape = cursor_shape_value(probe->cursor_shape);

        if (shape != 0) {
            if (!probe->cursor_shape_device) {
                probe->cursor_shape_device =
                    wp_cursor_shape_manager_v1_get_pointer(
                        probe->cursor_shape_manager, probe->pointer);
            }
            if (probe->cursor_shape_device) {
                wp_cursor_shape_device_v1_set_shape(
                    probe->cursor_shape_device, serial, shape);
                log_begin(probe, "cursor_shape");
                log_string(probe, "shape", probe->cursor_shape);
                log_uint(probe, "value", shape);
                log_uint(probe, "serial", serial);
                log_finish(probe);
            }
        }
    }
}

static void pointer_handle_leave(void *data, struct wl_pointer *pointer,
                                 uint32_t serial, struct wl_surface *surface)
{
    struct probe *probe = data;

    UNUSED(pointer);

    if (probe->pointer_surface == surface)
        probe->pointer_surface = NULL;

    log_begin(probe, "pointer_leave");
    log_uint(probe, "serial", serial);
    log_finish(probe);
}

static void pointer_handle_motion(void *data, struct wl_pointer *pointer,
                                  uint32_t time, wl_fixed_t surface_x,
                                  wl_fixed_t surface_y)
{
    struct probe *probe = data;

    UNUSED(pointer);

    probe->pointer_x = wl_fixed_to_double(surface_x);
    probe->pointer_y = wl_fixed_to_double(surface_y);

    if (probe->toplevel_drag_enabled && probe->press_active &&
        !probe->toplevel_drag_started) {
        double dx = probe->pointer_x - probe->press_x;
        double dy = probe->pointer_y - probe->press_y;

        if (dx * dx + dy * dy >= 25.0)
            start_toplevel_drag(probe);
    } else if (probe->dnd_source_enabled && probe->press_active &&
               !probe->dnd_source_started) {
        double dx = probe->pointer_x - probe->press_x;
        double dy = probe->pointer_y - probe->press_y;

        if (dx * dx + dy * dy >= 25.0)
            start_dnd_source(probe);
    }

    log_begin(probe, "pointer_motion");
    log_uint(probe, "timestamp", time);
    log_double(probe, "x", probe->pointer_x);
    log_double(probe, "y", probe->pointer_y);
    log_finish(probe);
}

/* Return the xdg resize edges for a point, or 0 when it is not a grip. */
static uint32_t csd_resize_edges_at(int width, int height, double x, double y)
{
    int grip = width < 32 || height < 32 ? 2 : 10;
    int left = x < grip;
    int right = x >= width - grip;
    int top = y < grip;
    int bottom = y >= height - grip;

    if (left && top)
        return XDG_TOPLEVEL_RESIZE_EDGE_TOP_LEFT;
    if (left && bottom)
        return XDG_TOPLEVEL_RESIZE_EDGE_BOTTOM_LEFT;
    if (right && top)
        return XDG_TOPLEVEL_RESIZE_EDGE_TOP_RIGHT;
    if (right && bottom)
        return XDG_TOPLEVEL_RESIZE_EDGE_BOTTOM_RIGHT;
    if (left)
        return XDG_TOPLEVEL_RESIZE_EDGE_LEFT;
    if (right)
        return XDG_TOPLEVEL_RESIZE_EDGE_RIGHT;
    if (top)
        return XDG_TOPLEVEL_RESIZE_EDGE_TOP;
    if (bottom)
        return XDG_TOPLEVEL_RESIZE_EDGE_BOTTOM;
    return 0;
}

static void drag_source_begin(struct probe *probe, const char *suffix,
                              char *event, size_t size)
{
    snprintf(event, size, "%s_%s",
             probe->drag_source_prefix ? probe->drag_source_prefix
                                       : "toplevel_drag",
             suffix);
    log_begin(probe, event);
}

static void drag_source_handle_target(void *data, struct wl_data_source *source,
                                      const char *mime_type)
{
    struct probe *probe = data;
    char event[64];

    UNUSED(source);
    drag_source_begin(probe, "target", event, sizeof(event));
    log_string(probe, "mime", mime_type ? mime_type : "");
    log_finish(probe);
}

static void drag_source_handle_send(void *data, struct wl_data_source *source,
                                    const char *mime_type, int32_t fd)
{
    struct probe *probe = data;
    const char payload[] = "toplevel drag payload";
    ssize_t written;
    char event[64];

    UNUSED(source);
    written = write(fd, payload, sizeof(payload) - 1);
    close(fd);
    drag_source_begin(probe, "send", event, sizeof(event));
    log_string(probe, "mime", mime_type ? mime_type : "");
    log_int(probe, "bytes", written < 0 ? 0 : (long)written);
    log_finish(probe);
}

static void drag_source_handle_cancelled(void *data, struct wl_data_source *source)
{
    struct probe *probe = data;
    char event[64];

    UNUSED(source);
    drag_source_begin(probe, "cancelled", event, sizeof(event));
    log_finish(probe);
}

static void drag_source_handle_drop_performed(void *data,
                                              struct wl_data_source *source)
{
    struct probe *probe = data;
    char event[64];

    UNUSED(source);
    drag_source_begin(probe, "drop_performed", event, sizeof(event));
    log_finish(probe);
}

static void drag_source_handle_finished(void *data, struct wl_data_source *source)
{
    struct probe *probe = data;
    char event[64];

    UNUSED(source);
    drag_source_begin(probe, "finished", event, sizeof(event));
    log_finish(probe);
}

static void drag_source_handle_action(void *data, struct wl_data_source *source,
                                      uint32_t action)
{
    struct probe *probe = data;
    char event[64];

    UNUSED(source);
    drag_source_begin(probe, "action", event, sizeof(event));
    log_int(probe, "action", (long)action);
    log_finish(probe);
}

static const struct wl_data_source_listener drag_source_listener = {
    .target = drag_source_handle_target,
    .send = drag_source_handle_send,
    .cancelled = drag_source_handle_cancelled,
    .dnd_drop_performed = drag_source_handle_drop_performed,
    .dnd_finished = drag_source_handle_finished,
    .action = drag_source_handle_action,
};

/* Start one xdg_toplevel_drag after the press that owns the implicit grab. */
static void start_toplevel_drag(struct probe *probe)
{
    struct xdg_toplevel *attached;
    const char *attached_title;

    if (!probe->toplevel_drag_enabled || probe->toplevel_drag_started)
        return;
    probe->toplevel_drag_started = true;
    if (!probe->toplevel_drag_manager || !probe->data_device_manager ||
        !probe->data_device || !probe->toplevel || !probe->surface) {
        log_event(probe, "toplevel_drag_unavailable",
                  ",\"manager\":%s,\"device\":%s,\"toplevel\":%s",
                  probe->toplevel_drag_manager ? "true" : "false",
                  probe->data_device ? "true" : "false",
                  probe->toplevel ? "true" : "false");
        return;
    }
    if (!probe->drag_source) {
        probe->drag_source_prefix = "toplevel_drag";
        probe->drag_source = wl_data_device_manager_create_data_source(
            probe->data_device_manager);
        if (!probe->drag_source) {
            log_event(probe, "toplevel_drag_unavailable",
                      ",\"reason\":\"no data source\"");
            return;
        }
        wl_data_source_add_listener(probe->drag_source, &drag_source_listener,
                                    probe);
        wl_data_source_offer(probe->drag_source, "text/plain;charset=utf-8");
        wl_data_source_set_actions(
            probe->drag_source, WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
    }
    attached = probe->toplevel;
    attached_title = probe->title;
    if (probe->toplevel_drag_detach) {
        if (!probe->detached || !probe->detached->toplevel) {
            log_event(probe, "toplevel_drag_unavailable",
                      ",\"reason\":\"no detached toplevel\"");
            return;
        }
        attached = probe->detached->toplevel;
        attached_title = probe->detached->title;
    }
    probe->toplevel_drag = xdg_toplevel_drag_manager_v1_get_xdg_toplevel_drag(
        probe->toplevel_drag_manager, probe->drag_source);
    xdg_toplevel_drag_v1_attach(probe->toplevel_drag, attached, 16, 16);
    log_begin(probe, "toplevel_drag_attach");
    log_string(probe, "title", attached_title);
    log_bool(probe, "detached", probe->toplevel_drag_detach);
    log_finish(probe);
    wl_data_device_start_drag(probe->data_device, probe->drag_source,
                              probe->surface, NULL, probe->press_serial);
    log_begin(probe, "toplevel_drag_start");
    log_uint(probe, "serial", probe->press_serial);
    log_uint(probe, "button", BTN_LEFT);
    log_double(probe, "x", probe->press_x);
    log_double(probe, "y", probe->press_y);
    log_finish(probe);
}

/* Offer each comma-separated MIME in a probe source list. */
static void offer_mime_list(struct probe *probe, const char *list)
{
    char *copy;
    char *save = NULL;
    char *item;
    size_t length;

    copy = strdup(list && *list ? list : "text/plain;charset=utf-8");
    if (!copy)
        return;
    for (item = strtok_r(copy, ",", &save); item;
         item = strtok_r(NULL, ",", &save)) {
        while (*item == ' ' || *item == '\t')
            item++;
        length = strlen(item);
        while (length > 0 && (item[length - 1] == ' ' || item[length - 1] == '\t'))
            item[--length] = '\0';
        if (*item)
            wl_data_source_offer(probe->drag_source, item);
    }
    free(copy);
}

/* Start one plain wl_data_source drag after the press that owns the grab. */
static void start_dnd_source(struct probe *probe)
{
    if (!probe->dnd_source_enabled || probe->dnd_source_started)
        return;
    probe->dnd_source_started = true;
    if (!probe->data_device_manager || !probe->data_device || !probe->surface) {
        log_event(probe, "dnd_source_unavailable",
                  ",\"manager\":%s,\"device\":%s,\"surface\":%s",
                  probe->data_device_manager ? "true" : "false",
                  probe->data_device ? "true" : "false",
                  probe->surface ? "true" : "false");
        return;
    }
    if (!probe->drag_source) {
        probe->drag_source_prefix = "dnd_source";
        probe->drag_source = wl_data_device_manager_create_data_source(
            probe->data_device_manager);
        if (!probe->drag_source) {
            log_event(probe, "dnd_source_unavailable",
                      ",\"reason\":\"no data source\"");
            return;
        }
        wl_data_source_add_listener(probe->drag_source, &drag_source_listener,
                                    probe);
        offer_mime_list(probe, probe->dnd_source_mime);
        wl_data_source_set_actions(
            probe->drag_source, WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY |
                                    WL_DATA_DEVICE_MANAGER_DND_ACTION_MOVE);
    }
    wl_data_device_start_drag(probe->data_device, probe->drag_source,
                              probe->surface, NULL, probe->press_serial);
    log_begin(probe, "dnd_source_start");
    log_uint(probe, "serial", probe->press_serial);
    log_string(probe, "mimes", probe->dnd_source_mime);
    log_finish(probe);
}

static void pointer_handle_button(void *data, struct wl_pointer *pointer,
                                  uint32_t serial, uint32_t time,
                                  uint32_t button, uint32_t state)
{
    struct probe *probe = data;
    bool pressed = state == WL_POINTER_BUTTON_STATE_PRESSED;

    UNUSED(pointer);

    if (button == BTN_LEFT) {
        probe->press_active = pressed;
        if (pressed) {
            probe->press_serial = serial;
            probe->press_time = time;
            probe->press_x = probe->pointer_x;
            probe->press_y = probe->pointer_y;
        }
    }

    log_begin(probe, "pointer_button");
    log_uint(probe, "serial", serial);
    log_uint(probe, "timestamp", time);
    log_uint(probe, "button", button);
    log_string(probe, "button_name", button_name(button));
    log_string(probe, "state", pressed ? "pressed" : "released");
    log_finish(probe);

    if (pressed && button == BTN_LEFT && probe->csd &&
        probe->pointer_surface == probe->surface) {
        uint32_t edges = csd_resize_edges_at(probe->width, probe->height,
                                             probe->pointer_x,
                                             probe->pointer_y);
        int titlebar = probe->height < 80 ? 12 : 36;

        if (edges != 0) {
            probe->resize_sent = true;
            xdg_toplevel_resize(probe->toplevel, probe->seat, serial, edges);
            log_event(probe, "resize_request",
                      ",\"edges\":%u,\"x\":%.1f,\"y\":%.1f", edges,
                      probe->pointer_x, probe->pointer_y);
        } else if (probe->pointer_y < titlebar) {
            probe->move_sent = true;
            xdg_toplevel_move(probe->toplevel, probe->seat, serial);
            log_event(probe, "move_request", ",\"x\":%.1f,\"y\":%.1f",
                      probe->pointer_x, probe->pointer_y);
        }
    } else if (pressed && button == BTN_LEFT && probe->child &&
               !probe->child->ssd &&
               probe->pointer_surface == probe->child->surface) {
        struct child_window *child = probe->child;
        uint32_t edges = csd_resize_edges_at(child->width, child->height,
                                             probe->pointer_x,
                                             probe->pointer_y);
        int titlebar = child->height < 80 ? 12 : 36;

        if (edges != 0) {
            xdg_toplevel_resize(child->toplevel, probe->seat, serial, edges);
            log_event(probe, "child_resize_request",
                      ",\"edges\":%u,\"x\":%.1f,\"y\":%.1f", edges,
                      probe->pointer_x, probe->pointer_y);
        } else if (probe->pointer_y < titlebar) {
            xdg_toplevel_move(child->toplevel, probe->seat, serial);
            log_event(probe, "child_move_request", ",\"x\":%.1f,\"y\":%.1f",
                      probe->pointer_x, probe->pointer_y);
        }
    }

    if (pressed && button == BTN_LEFT && probe->exit_on == EXIT_ON_CLICK)
        request_exit(probe, "click", 0);
}

static void pointer_handle_axis(void *data, struct wl_pointer *pointer,
                                uint32_t time, uint32_t axis,
                                wl_fixed_t value)
{
    struct probe *probe = data;

    UNUSED(pointer);

    log_begin(probe, "pointer_axis");
    log_uint(probe, "timestamp", time);
    log_string(probe, "axis",
               axis == WL_POINTER_AXIS_VERTICAL_SCROLL ? "vertical"
                                                       : "horizontal");
    log_double(probe, "value", wl_fixed_to_double(value));
    log_finish(probe);
}

static const struct wl_pointer_listener pointer_listener = {
    .enter = pointer_handle_enter,
    .leave = pointer_handle_leave,
    .motion = pointer_handle_motion,
    .button = pointer_handle_button,
    .axis = pointer_handle_axis,
};

/* ------------------------------------------------------------------ */
/* Keyboard                                                           */
/* ------------------------------------------------------------------ */

static void keyboard_handle_keymap(void *data, struct wl_keyboard *keyboard,
                                   uint32_t format, int32_t fd, uint32_t size)
{
    struct probe *probe = data;
    struct xkb_keymap *keymap = NULL;
    struct xkb_state *state = NULL;
    void *map;
    char *text;
    bool compiled = false;

    UNUSED(keyboard);

    if (format != WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1 || size == 0) {
        close(fd);
        log_begin(probe, "keyboard_keymap");
        log_uint(probe, "size", size);
        log_string(probe, "format",
                   format == WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1 ? "xkb_v1"
                                                              : "unknown");
        log_bool(probe, "compiled", false);
        log_finish(probe);
        return;
    }

    map = mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    if (map == MAP_FAILED) {
        log_begin(probe, "keyboard_keymap");
        log_uint(probe, "size", size);
        log_string(probe, "format", "xkb_v1");
        log_bool(probe, "compiled", false);
        log_string(probe, "error", strerror(errno));
        log_finish(probe);
        return;
    }

    text = malloc((size_t)size + 1);
    if (text) {
        memcpy(text, map, size);
        text[size] = '\0';
        if (probe->xkb_context)
            keymap = xkb_keymap_new_from_string(
                probe->xkb_context, text, XKB_KEYMAP_FORMAT_TEXT_V1,
                XKB_KEYMAP_COMPILE_NO_FLAGS);
        free(text);
    }

    if (keymap)
        state = xkb_state_new(keymap);

    if (!keymap || !state) {
        if (state)
            xkb_state_unref(state);
        if (keymap)
            xkb_keymap_unref(keymap);
        munmap(map, size);
        log_begin(probe, "keyboard_keymap");
        log_uint(probe, "size", size);
        log_string(probe, "format", "xkb_v1");
        log_bool(probe, "compiled", false);
        log_finish(probe);
        return;
    }

    if (probe->xkb_state)
        xkb_state_unref(probe->xkb_state);
    if (probe->xkb_keymap)
        xkb_keymap_unref(probe->xkb_keymap);
    if (probe->keymap_map)
        munmap(probe->keymap_map, probe->keymap_size);

    probe->xkb_keymap = keymap;
    probe->xkb_state = state;
    probe->keymap_map = map;
    probe->keymap_size = size;
    compiled = true;

    log_begin(probe, "keyboard_keymap");
    log_uint(probe, "size", size);
    log_string(probe, "format", "xkb_v1");
    log_bool(probe, "compiled", compiled);
    log_uint(probe, "layouts", xkb_keymap_num_layouts(keymap));
    log_finish(probe);
}

static void keyboard_handle_enter(void *data, struct wl_keyboard *keyboard,
                                  uint32_t serial, struct wl_surface *surface,
                                  struct wl_array *keys)
{
    struct probe *probe = data;
    uint32_t *key;
    size_t count = 0;

    UNUSED(keyboard);
    UNUSED(surface);

    wl_array_for_each(key, keys) {
        UNUSED(key);
        count++;
    }

    log_begin(probe, "keyboard_enter");
    log_uint(probe, "serial", serial);
    log_uint(probe, "keys_down", count);
    log_finish(probe);
}

static void keyboard_handle_leave(void *data, struct wl_keyboard *keyboard,
                                  uint32_t serial, struct wl_surface *surface)
{
    struct probe *probe = data;

    UNUSED(keyboard);
    UNUSED(surface);

    log_begin(probe, "keyboard_leave");
    log_uint(probe, "serial", serial);
    log_finish(probe);
}

static void keyboard_handle_key(void *data, struct wl_keyboard *keyboard,
                                uint32_t serial, uint32_t time, uint32_t key,
                                uint32_t state)
{
    struct probe *probe = data;
    xkb_keysym_t keysym = 0;
    char keysym_name[64] = "";
    char utf8[64] = "";
    char modifiers[64] = "";
    bool pressed = state == WL_KEYBOARD_KEY_STATE_PRESSED;
    bool exit_match = false;

    UNUSED(keyboard);

    if (probe->xkb_state) {
        /* wl_keyboard delivers evdev codes; xkbcommon wants XKB keycodes
         * (evdev + 8). */
        xkb_keycode_t xkb_key = (xkb_keycode_t)key + 8;
        keysym = xkb_state_key_get_one_sym(probe->xkb_state, xkb_key);
        xkb_keysym_get_name(keysym, keysym_name, sizeof(keysym_name));
        xkb_state_key_get_utf8(probe->xkb_state, xkb_key, utf8, sizeof(utf8));
    }
    format_modifiers(probe, modifiers, sizeof(modifiers));

    log_begin(probe, "keyboard_key");
    log_uint(probe, "serial", serial);
    log_uint(probe, "timestamp", time);
    log_uint(probe, "key", key);
    log_int(probe, "keycode", (long)key + 8);
    log_string(probe, "state", pressed ? "pressed" : "released");
    log_uint(probe, "keysym", keysym);
    log_string(probe, "keysym_name", keysym_name);
    log_string(probe, "utf8", utf8);
    log_string(probe, "modifiers", modifiers);
    log_finish(probe);

    if (pressed && probe->exit_on == EXIT_ON_KEY) {
        if (strcmp(utf8, probe->exit_key) == 0)
            exit_match = true;
        else if (keysym_name[0] && strcmp(keysym_name, probe->exit_key) == 0)
            exit_match = true;
    }

    if (exit_match)
        request_exit(probe, "key", 0);
}

static void keyboard_handle_modifiers(void *data, struct wl_keyboard *keyboard,
                                      uint32_t serial, uint32_t depressed,
                                      uint32_t latched, uint32_t locked,
                                      uint32_t group)
{
    struct probe *probe = data;
    char modifiers[64] = "";

    UNUSED(keyboard);

    if (probe->xkb_state)
        xkb_state_update_mask(probe->xkb_state, depressed, latched, locked, 0, 0,
                              group);

    format_modifiers(probe, modifiers, sizeof(modifiers));

    log_begin(probe, "keyboard_modifiers");
    log_uint(probe, "serial", serial);
    log_uint(probe, "depressed", depressed);
    log_uint(probe, "latched", latched);
    log_uint(probe, "locked", locked);
    log_uint(probe, "group", group);
    log_string(probe, "modifiers", modifiers);
    log_finish(probe);
}

static const struct wl_keyboard_listener keyboard_listener = {
    .keymap = keyboard_handle_keymap,
    .enter = keyboard_handle_enter,
    .leave = keyboard_handle_leave,
    .key = keyboard_handle_key,
    .modifiers = keyboard_handle_modifiers,
};

static void dnd_offer_handle_offer(void *data, struct wl_data_offer *offer,
                                   const char *mime_type)
{
    struct probe *probe = data;

    UNUSED(offer);
    log_event(probe, "dnd_offer_mime", ",\"mime\":\"%s\"", mime_type);
    if (probe->dnd_mime[0])
        return;
    if (!strcmp(mime_type, "text/uri-list") ||
        !strcmp(mime_type, "text/plain;charset=utf-8") ||
        !strcmp(mime_type, "text/plain") ||
        !strcmp(mime_type, "UTF8_STRING") ||
        !strncmp(mime_type, "image/", 6))
        snprintf(probe->dnd_mime, sizeof(probe->dnd_mime), "%s", mime_type);
}

static void dnd_offer_handle_source_actions(void *data,
                                            struct wl_data_offer *offer,
                                            uint32_t source_actions)
{
    UNUSED(data);
    UNUSED(offer);
    UNUSED(source_actions);
}

static void dnd_offer_handle_action(void *data, struct wl_data_offer *offer,
                                    uint32_t dnd_action)
{
    UNUSED(data);
    UNUSED(offer);
    UNUSED(dnd_action);
}

static const struct wl_data_offer_listener dnd_offer_listener = {
    .offer = dnd_offer_handle_offer,
    .source_actions = dnd_offer_handle_source_actions,
    .action = dnd_offer_handle_action,
};

static void dnd_handle_data_offer(void *data, struct wl_data_device *device,
                                  struct wl_data_offer *offer)
{
    struct probe *probe = data;

    UNUSED(device);
    if (probe->dnd_offer)
        wl_data_offer_destroy(probe->dnd_offer);
    probe->dnd_offer = offer;
    probe->dnd_mime[0] = '\0';
    probe->dnd_motions = 0;
    wl_data_offer_add_listener(offer, &dnd_offer_listener, probe);
    log_event(probe, "dnd_data_offer", "");
}

static void dnd_handle_enter(void *data, struct wl_data_device *device,
                             uint32_t serial, struct wl_surface *surface,
                             wl_fixed_t x, wl_fixed_t y,
                             struct wl_data_offer *offer)
{
    struct probe *probe = data;

    UNUSED(device);
    UNUSED(surface);
    log_begin(probe, "dnd_enter");
    log_double(probe, "x", wl_fixed_to_double(x));
    log_double(probe, "y", wl_fixed_to_double(y));
    log_string(probe, "mime", probe->dnd_mime);
    if (offer && probe->dnd_mime[0]) {
        wl_data_offer_accept(offer, serial, probe->dnd_mime);
        wl_data_offer_set_actions(
            offer, WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY,
            WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
        probe->dnd_accepted = true;
    }
    log_finish(probe);
}

static void dnd_handle_leave(void *data, struct wl_data_device *device)
{
    struct probe *probe = data;

    UNUSED(device);
    probe->dnd_accepted = false;
    log_event(probe, "dnd_leave", "");
}

static void dnd_handle_motion(void *data, struct wl_data_device *device,
                              uint32_t time, wl_fixed_t x, wl_fixed_t y)
{
    struct probe *probe = data;

    UNUSED(device);
    UNUSED(time);
    probe->dnd_motions++;
    log_begin(probe, "dnd_motion");
    log_double(probe, "x", wl_fixed_to_double(x));
    log_double(probe, "y", wl_fixed_to_double(y));
    log_finish(probe);
}

static void dnd_handle_drop(void *data, struct wl_data_device *device)
{
    struct probe *probe = data;
    char buffer[65536];
    int fds[2];
    ssize_t length;

    UNUSED(device);
    log_event(probe, "dnd_drop", "");
    if (!probe->dnd_offer || !probe->dnd_accepted || !probe->dnd_mime[0])
        return;
    if (pipe(fds) != 0)
        return;
    wl_data_offer_receive(probe->dnd_offer, probe->dnd_mime, fds[1]);
    close(fds[1]);
    wl_display_flush(probe->display);
    if (probe->toplevel_drag_enabled || probe->dnd_source_enabled) {
        int flags = fcntl(fds[0], F_GETFL, 0);

        if (flags >= 0)
            fcntl(fds[0], F_SETFL, flags | O_NONBLOCK);
        probe->dnd_read_fd = fds[0];
        probe->dnd_read_len = 0;
        probe->dnd_read_pending = true;
        return;
    }
    length = read(fds[0], buffer, sizeof(buffer) - 1);
    close(fds[0]);
    if (length < 0)
        length = 0;
    buffer[length] = '\0';
    log_begin(probe, "dnd_data");
    log_string(probe, "mime", probe->dnd_mime);
    log_int(probe, "bytes", length);
    log_string(probe, "text", buffer);
    log_finish(probe);
    wl_data_offer_finish(probe->dnd_offer);
    wl_data_offer_destroy(probe->dnd_offer);
    probe->dnd_offer = NULL;
    probe->dnd_accepted = false;
}

static void text_input_handle_enter(void *data, struct zwp_text_input_v3 *text_input,
                                    struct wl_surface *surface)
{
    struct probe *probe = data;

    UNUSED(surface);
    log_event(probe, "text_input_enter", "");
    zwp_text_input_v3_enable(text_input);
    zwp_text_input_v3_set_content_type(
        text_input, ZWP_TEXT_INPUT_V3_CONTENT_HINT_NONE,
        ZWP_TEXT_INPUT_V3_CONTENT_PURPOSE_NORMAL);
    zwp_text_input_v3_commit(text_input);
}

static void text_input_handle_leave(void *data, struct zwp_text_input_v3 *text_input,
                                    struct wl_surface *surface)
{
    struct probe *probe = data;

    UNUSED(text_input);
    UNUSED(surface);
    log_event(probe, "text_input_leave", "");
}

static void text_input_handle_preedit_string(void *data,
                                             struct zwp_text_input_v3 *text_input,
                                             const char *text,
                                             int32_t cursor_begin,
                                             int32_t cursor_end)
{
    struct probe *probe = data;

    UNUSED(text_input);
    log_begin(probe, "text_input_preedit");
    log_string(probe, "text", text);
    log_int(probe, "cursor_begin", cursor_begin);
    log_int(probe, "cursor_end", cursor_end);
    log_finish(probe);
}

static void text_input_handle_commit_string(void *data,
                                            struct zwp_text_input_v3 *text_input,
                                            const char *text)
{
    struct probe *probe = data;

    UNUSED(text_input);
    log_begin(probe, "text_input_commit");
    log_string(probe, "text", text);
    log_finish(probe);
}

static void text_input_handle_delete_surrounding_text(
    void *data, struct zwp_text_input_v3 *text_input, uint32_t before_length,
    uint32_t after_length)
{
    struct probe *probe = data;

    UNUSED(text_input);
    log_begin(probe, "text_input_delete");
    log_uint(probe, "before", before_length);
    log_uint(probe, "after", after_length);
    log_finish(probe);
}

static void text_input_handle_done(void *data, struct zwp_text_input_v3 *text_input,
                                   uint32_t serial)
{
    struct probe *probe = data;

    UNUSED(text_input);
    log_begin(probe, "text_input_done");
    log_uint(probe, "serial", serial);
    log_finish(probe);
}

static const struct zwp_text_input_v3_listener text_input_listener = {
    .enter = text_input_handle_enter,
    .leave = text_input_handle_leave,
    .preedit_string = text_input_handle_preedit_string,
    .commit_string = text_input_handle_commit_string,
    .delete_surrounding_text = text_input_handle_delete_surrounding_text,
    .done = text_input_handle_done,
};


static void tablet_handle_name(void *data, struct zwp_tablet_v2 *tablet,
                               const char *name)
{
    struct probe *probe = data;
    UNUSED(tablet);
    log_event(probe, "tablet_name", ",\"name\":\"%s\"", name);
}

static void tablet_handle_id(void *data, struct zwp_tablet_v2 *tablet,
                             uint32_t vid, uint32_t pid)
{
    struct probe *probe = data;
    UNUSED(tablet);
    log_event(probe, "tablet_id", ",\"vid\":%u,\"pid\":%u", vid, pid);
}

static void tablet_handle_path(void *data, struct zwp_tablet_v2 *tablet,
                               const char *path)
{
    struct probe *probe = data;
    UNUSED(tablet);
    log_event(probe, "tablet_path", ",\"path\":\"%s\"", path);
}

static void tablet_handle_done(void *data, struct zwp_tablet_v2 *tablet)
{
    struct probe *probe = data;
    UNUSED(tablet);
    log_event(probe, "tablet_done", "");
}

static void tablet_handle_removed(void *data, struct zwp_tablet_v2 *tablet)
{
    struct probe *probe = data;
    UNUSED(tablet);
    log_event(probe, "tablet_removed", "");
}

static void tablet_handle_bustype(void *data, struct zwp_tablet_v2 *tablet,
                                  uint32_t bustype)
{
    struct probe *probe = data;
    UNUSED(tablet);
    log_event(probe, "tablet_bustype", ",\"bustype\":%u", bustype);
}

static const struct zwp_tablet_v2_listener tablet_listener = {
    .name = tablet_handle_name,
    .id = tablet_handle_id,
    .path = tablet_handle_path,
    .done = tablet_handle_done,
    .removed = tablet_handle_removed,
    .bustype = tablet_handle_bustype,
};

static void tablet_tool_handle_type(void *data, struct zwp_tablet_tool_v2 *tool,
                                    uint32_t tool_type)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_tool_type", ",\"type\":%u", tool_type);
}

static void tablet_tool_handle_hardware_serial(void *data,
                                               struct zwp_tablet_tool_v2 *tool,
                                               uint32_t hi, uint32_t lo)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_tool_serial", ",\"hi\":%u,\"lo\":%u", hi, lo);
}

static void tablet_tool_handle_hardware_id(void *data,
                                           struct zwp_tablet_tool_v2 *tool,
                                           uint32_t hi, uint32_t lo)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_tool_hardware_id", ",\"hi\":%u,\"lo\":%u", hi, lo);
}

static void tablet_tool_handle_capability(void *data,
                                          struct zwp_tablet_tool_v2 *tool,
                                          uint32_t capability)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_tool_capability", ",\"capability\":%u", capability);
}

static void tablet_tool_handle_done(void *data, struct zwp_tablet_tool_v2 *tool)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_tool_done", "");
}

static void tablet_tool_handle_removed(void *data,
                                       struct zwp_tablet_tool_v2 *tool)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_tool_removed", "");
}

static void tablet_tool_handle_proximity_in(void *data,
                                            struct zwp_tablet_tool_v2 *tool,
                                            uint32_t serial,
                                            struct zwp_tablet_v2 *tablet,
                                            struct wl_surface *surface)
{
    struct probe *probe = data;
    UNUSED(tool);
    UNUSED(tablet);
    UNUSED(surface);
    log_event(probe, "tablet_proximity_in", ",\"serial\":%u", serial);
}

static void tablet_tool_handle_proximity_out(void *data,
                                             struct zwp_tablet_tool_v2 *tool)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_proximity_out", "");
}

static void tablet_tool_handle_down(void *data,
                                    struct zwp_tablet_tool_v2 *tool,
                                    uint32_t serial)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_down", ",\"serial\":%u", serial);
}

static void tablet_tool_handle_up(void *data, struct zwp_tablet_tool_v2 *tool)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_up", "");
}

static void tablet_tool_handle_motion(void *data,
                                      struct zwp_tablet_tool_v2 *tool,
                                      wl_fixed_t x, wl_fixed_t y)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_motion", ",\"x\":%.2f,\"y\":%.2f",
              wl_fixed_to_double(x), wl_fixed_to_double(y));
}

static void tablet_tool_handle_pressure(void *data,
                                        struct zwp_tablet_tool_v2 *tool,
                                        uint32_t pressure)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_pressure", ",\"pressure\":%u", pressure);
}

static void tablet_tool_handle_distance(void *data,
                                        struct zwp_tablet_tool_v2 *tool,
                                        uint32_t distance)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_distance", ",\"distance\":%u", distance);
}

static void tablet_tool_handle_tilt(void *data,
                                    struct zwp_tablet_tool_v2 *tool,
                                    wl_fixed_t x, wl_fixed_t y)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_tilt", ",\"x\":%.2f,\"y\":%.2f",
              wl_fixed_to_double(x), wl_fixed_to_double(y));
}

static void tablet_tool_handle_rotation(void *data,
                                        struct zwp_tablet_tool_v2 *tool,
                                        wl_fixed_t degrees)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_rotation", ",\"degrees\":%.2f",
              wl_fixed_to_double(degrees));
}

static void tablet_tool_handle_slider(void *data,
                                      struct zwp_tablet_tool_v2 *tool,
                                      int32_t position)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_slider", ",\"position\":%d", position);
}

static void tablet_tool_handle_wheel(void *data,
                                     struct zwp_tablet_tool_v2 *tool,
                                     wl_fixed_t degrees, int32_t clicks)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_wheel", ",\"degrees\":%.2f,\"clicks\":%d",
              wl_fixed_to_double(degrees), clicks);
}

static void tablet_tool_handle_button(void *data,
                                      struct zwp_tablet_tool_v2 *tool,
                                      uint32_t serial, uint32_t button,
                                      uint32_t state)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_button", ",\"serial\":%u,\"button\":%u,\"state\":%u",
              serial, button, state);
}

static void tablet_tool_handle_frame(void *data,
                                     struct zwp_tablet_tool_v2 *tool,
                                     uint32_t time)
{
    struct probe *probe = data;
    UNUSED(tool);
    log_event(probe, "tablet_frame", ",\"time\":%u", time);
}

static const struct zwp_tablet_tool_v2_listener tablet_tool_listener = {
    .type = tablet_tool_handle_type,
    .hardware_serial = tablet_tool_handle_hardware_serial,
    .hardware_id_wacom = tablet_tool_handle_hardware_id,
    .capability = tablet_tool_handle_capability,
    .done = tablet_tool_handle_done,
    .removed = tablet_tool_handle_removed,
    .proximity_in = tablet_tool_handle_proximity_in,
    .proximity_out = tablet_tool_handle_proximity_out,
    .down = tablet_tool_handle_down,
    .up = tablet_tool_handle_up,
    .motion = tablet_tool_handle_motion,
    .pressure = tablet_tool_handle_pressure,
    .distance = tablet_tool_handle_distance,
    .tilt = tablet_tool_handle_tilt,
    .rotation = tablet_tool_handle_rotation,
    .slider = tablet_tool_handle_slider,
    .wheel = tablet_tool_handle_wheel,
    .button = tablet_tool_handle_button,
    .frame = tablet_tool_handle_frame,
};

static void tablet_seat_handle_tablet_added(void *data,
                                           struct zwp_tablet_seat_v2 *seat,
                                           struct zwp_tablet_v2 *tablet)
{
    struct probe *probe = data;
    UNUSED(seat);
    probe->tablet = tablet;
    zwp_tablet_v2_add_listener(tablet, &tablet_listener, probe);
    log_event(probe, "tablet_added", "");
}

static void tablet_seat_handle_tool_added(void *data,
                                          struct zwp_tablet_seat_v2 *seat,
                                          struct zwp_tablet_tool_v2 *tool)
{
    struct probe *probe = data;
    UNUSED(seat);
    probe->tablet_tool = tool;
    zwp_tablet_tool_v2_add_listener(tool, &tablet_tool_listener, probe);
    log_event(probe, "tablet_tool_added", "");
}

static void tablet_seat_handle_pad_added(void *data,
                                         struct zwp_tablet_seat_v2 *seat,
                                         struct zwp_tablet_pad_v2 *pad)
{
    struct probe *probe = data;
    UNUSED(seat);
    UNUSED(pad);
    log_event(probe, "tablet_pad_added", "");
}

static const struct zwp_tablet_seat_v2_listener tablet_seat_listener = {
    .tablet_added = tablet_seat_handle_tablet_added,
    .tool_added = tablet_seat_handle_tool_added,
    .pad_added = tablet_seat_handle_pad_added,
};

static void create_tablet(struct probe *probe)
{
    if (!probe->tablet_enabled || !probe->tablet_manager || !probe->seat ||
        probe->tablet_seat)
        return;
    probe->tablet_seat =
        zwp_tablet_manager_v2_get_tablet_seat(probe->tablet_manager,
                                              probe->seat);
    if (probe->tablet_seat) {
        zwp_tablet_seat_v2_add_listener(probe->tablet_seat,
                                        &tablet_seat_listener, probe);
        log_event(probe, "tablet_seat", "");
    }
}

static void create_text_input(struct probe *probe)
{
    if (!probe->text_input_enabled || !probe->text_input_manager ||
        !probe->seat || probe->text_input)
        return;
    probe->text_input =
        zwp_text_input_manager_v3_get_text_input(probe->text_input_manager,
                                                 probe->seat);
    if (probe->text_input) {
        zwp_text_input_v3_add_listener(probe->text_input, &text_input_listener,
                                       probe);
        if (probe->text_input_v2 &&
            probe->text_input_manager_version >= 2) {
            /* Version-2 request. A proxy that advertised version 2 but
             * replayed the bind at version 1 makes the backend reject this. */
            zwp_text_input_v3_show_input_panel(probe->text_input);
            zwp_text_input_v3_commit(probe->text_input);
            log_event(probe, "text_input_v2_request", "");
        }
    }
}

static void dnd_handle_selection(void *data, struct wl_data_device *device,
                                 struct wl_data_offer *offer)
{
    UNUSED(data);
    UNUSED(device);
    if (offer)
        wl_data_offer_destroy(offer);
}

static const struct wl_data_device_listener dnd_device_listener = {
    .data_offer = dnd_handle_data_offer,
    .enter = dnd_handle_enter,
    .leave = dnd_handle_leave,
    .motion = dnd_handle_motion,
    .drop = dnd_handle_drop,
    .selection = dnd_handle_selection,
};

static void seat_handle_capabilities(void *data, struct wl_seat *seat,
                                     uint32_t capabilities)
{
    struct probe *probe = data;

    if (probe->dnd && probe->data_device_manager && !probe->data_device) {
        probe->data_device = wl_data_device_manager_get_data_device(
            probe->data_device_manager, seat);
        wl_data_device_add_listener(probe->data_device, &dnd_device_listener,
                                    probe);
    }
    if ((capabilities & WL_SEAT_CAPABILITY_POINTER) && !probe->pointer) {
        probe->pointer = wl_seat_get_pointer(seat);
        wl_pointer_add_listener(probe->pointer, &pointer_listener, probe);
    }
    if ((capabilities & WL_SEAT_CAPABILITY_KEYBOARD) && !probe->keyboard) {
        probe->keyboard = wl_seat_get_keyboard(seat);
        wl_keyboard_add_listener(probe->keyboard, &keyboard_listener, probe);
    }
    create_text_input(probe);
    create_tablet(probe);
}

static const struct wl_seat_listener seat_listener = {
    .capabilities = seat_handle_capabilities,
};

/* ------------------------------------------------------------------ */
/* Setup and teardown                                                 */
/* ------------------------------------------------------------------ */

static int connect_aux_display(struct probe *probe)
{
    if (!probe->aux_connection)
        return 0;

    probe->aux_display = wl_display_connect(NULL);
    if (!probe->aux_display)
        return -1;
    probe->aux_registry = wl_display_get_registry(probe->aux_display);
    if (!probe->aux_registry)
        return -1;
    wl_registry_add_listener(probe->aux_registry, &aux_registry_listener,
                             probe);
    if (wl_display_roundtrip(probe->aux_display) < 0)
        return -1;
    log_event(probe, "aux_connection", "");
    return 0;
}

static int connect_display(struct probe *probe)
{
    probe->display = wl_display_connect(NULL);
    if (!probe->display)
        return -1;

    probe->registry = wl_display_get_registry(probe->display);
    wl_registry_add_listener(probe->registry, &registry_listener, probe);

    if (wl_display_roundtrip(probe->display) < 0)
        return -1;

    if (probe->marker_global) {
        log_begin(probe, "registry_marker");
        log_string(probe, "interface", probe->marker_global);
        log_bool(probe, "present_first_roundtrip", probe->marker_seen);
        log_uint(probe, "outputs", probe->output_count);
        log_finish(probe);
    }

    if (!probe->shm || !probe->compositor || !probe->wm_base)
        return -2;

    if (probe->shm)
        wl_shm_add_listener(probe->shm, &shm_listener, probe);
    if (probe->seat)
        wl_seat_add_listener(probe->seat, &seat_listener, probe);
    if (probe->output)
        wl_output_add_listener(probe->output, &output_listener, probe);
    if (probe->wm_base)
        xdg_wm_base_add_listener(probe->wm_base, &wm_base_listener, probe);
    create_tablet(probe);

    if (wl_display_roundtrip(probe->display) < 0)
        return -1;

    return 0;
}

static const struct xdg_toplevel_session_v1_listener
    toplevel_session_listener;

static void attach_toplevel_session(struct probe *probe)
{
    if (!probe->session || !probe->toplevel || probe->session_attached)
        return;
    if (probe->session_request_id && *probe->session_request_id)
        probe->toplevel_session = xdg_session_v1_restore_toplevel(
            probe->session, probe->toplevel, probe->session_name);
    else
        probe->toplevel_session = xdg_session_v1_add_toplevel(
            probe->session, probe->toplevel, probe->session_name);
    if (!probe->toplevel_session)
        return;
    xdg_toplevel_session_v1_add_listener(
        probe->toplevel_session, &toplevel_session_listener, probe);
    probe->session_attached = true;
    log_begin(probe, "session_attach");
    log_string(probe, "name", probe->session_name);
    log_bool(probe, "restore",
             probe->session_request_id && *probe->session_request_id);
    log_finish(probe);
}

static void session_handle_created(void *data, struct xdg_session_v1 *session,
                                   const char *session_id)
{
    struct probe *probe = data;

    UNUSED(session);
    snprintf(probe->session_id, sizeof(probe->session_id), "%s", session_id);
    log_begin(probe, "session_created");
    log_string(probe, "session_id", session_id);
    log_finish(probe);
    attach_toplevel_session(probe);
}

static void session_handle_restored(void *data, struct xdg_session_v1 *session)
{
    struct probe *probe = data;

    UNUSED(session);
    probe->session_was_restored = true;
    log_begin(probe, "session_restored");
    log_string(probe, "session_id", probe->session_id);
    log_finish(probe);
    attach_toplevel_session(probe);
}

static void session_handle_replaced(void *data, struct xdg_session_v1 *session)
{
    struct probe *probe = data;

    UNUSED(session);
    log_event(probe, "session_replaced", "");
}

static const struct xdg_session_v1_listener session_listener = {
    .created = session_handle_created,
    .restored = session_handle_restored,
    .replaced = session_handle_replaced,
};

static void toplevel_session_handle_restored(
    void *data, struct xdg_toplevel_session_v1 *toplevel_session)
{
    struct probe *probe = data;

    UNUSED(toplevel_session);
    log_begin(probe, "toplevel_session_restored");
    log_string(probe, "session_id", probe->session_id);
    log_string(probe, "name", probe->session_name);
    log_finish(probe);
}

static const struct xdg_toplevel_session_v1_listener toplevel_session_listener = {
    .restored = toplevel_session_handle_restored,
};

static void create_session(struct probe *probe)
{
    if (!probe->session_enabled)
        return;
    if (!probe->session_manager) {
        log_event(probe, "session_unavailable", "");
        return;
    }
    probe->session = xdg_session_manager_v1_get_session(
        probe->session_manager,
        XDG_SESSION_MANAGER_V1_REASON_LAUNCH,
        (probe->session_request_id && *probe->session_request_id)
            ? probe->session_request_id
            : NULL);
    if (!probe->session) {
        log_event(probe, "session_error", "get_session returned NULL");
        return;
    }
    xdg_session_v1_add_listener(probe->session, &session_listener, probe);
    /* created/restored arrives before the first commit, and the callback
     * attaches the toplevel. Flush so the attach request is queued before the
     * surface commit. */
    if (wl_display_roundtrip(probe->display) < 0) {
        log_event(probe, "session_error", "roundtrip failed");
        return;
    }
    attach_toplevel_session(probe);
    if (wl_display_roundtrip(probe->display) < 0)
        log_event(probe, "session_error", "attach roundtrip failed");
}

static int create_window(struct probe *probe)
{
    probe->surface = wl_compositor_create_surface(probe->compositor);
    if (!probe->surface)
        return -1;

    wl_surface_add_listener(probe->surface, &surface_listener, probe);

    probe->xdg_surface =
        xdg_wm_base_get_xdg_surface(probe->wm_base, probe->surface);
    if (!probe->xdg_surface)
        return -1;
    xdg_surface_add_listener(probe->xdg_surface, &xdg_surface_listener, probe);

    probe->toplevel = xdg_surface_get_toplevel(probe->xdg_surface);
    if (!probe->toplevel)
        return -1;
    xdg_toplevel_add_listener(probe->toplevel, &toplevel_listener, probe);

    xdg_toplevel_set_app_id(probe->toplevel, probe->app_id);
    xdg_toplevel_set_title(probe->toplevel, probe->title);

    if (probe->use_kde && probe->kde_decoration_manager &&
        probe->decoration_request != DECORATION_NONE) {
        uint32_t mode =
            probe->decoration_request == DECORATION_SERVER
                ? ORG_KDE_KWIN_SERVER_DECORATION_MODE_SERVER
                : ORG_KDE_KWIN_SERVER_DECORATION_MODE_CLIENT;

        probe->kde_decoration =
            org_kde_kwin_server_decoration_manager_create(
                probe->kde_decoration_manager, probe->surface);
        if (!probe->kde_decoration)
            return -1;
        org_kde_kwin_server_decoration_add_listener(
            probe->kde_decoration, &kde_decoration_listener, probe);
        org_kde_kwin_server_decoration_request_mode(probe->kde_decoration,
                                                       mode);
        probe->decoration_configured = false;
    } else if (probe->decoration_manager &&
               probe->decoration_request != DECORATION_NONE) {
        uint32_t mode =
            probe->decoration_request == DECORATION_SERVER
                ? ZXDG_TOPLEVEL_DECORATION_V1_MODE_SERVER_SIDE
                : ZXDG_TOPLEVEL_DECORATION_V1_MODE_CLIENT_SIDE;

        probe->decoration = zxdg_decoration_manager_v1_get_toplevel_decoration(
            probe->decoration_manager, probe->toplevel);
        if (!probe->decoration)
            return -1;
        zxdg_toplevel_decoration_v1_add_listener(
            probe->decoration, &decoration_listener, probe);
        zxdg_toplevel_decoration_v1_set_mode(probe->decoration, mode);
        probe->decoration_configured = false;
    } else {
        bool unavailable =
            probe->decoration_request != DECORATION_NONE &&
            !probe->decoration_manager && !probe->kde_decoration_manager;

        probe->decoration_configured = true;
        log_begin(probe, "decoration_configure");
        log_string(probe, "mode", unavailable ? "unavailable" : "none");
        log_int(probe, "mode_value", unavailable ? -1 : 0);
        log_string(probe, "requested", probe->decoration_name);
        log_string(probe, "source",
                   probe->use_kde ? "kde" :
                       (probe->decoration_manager ? "request" : "no_manager"));
        log_finish(probe);
    }

    create_session(probe);

    wl_surface_commit(probe->surface);

    log_begin(probe, "ready");
    log_string(probe, "app_id", probe->app_id);
    log_string(probe, "title", probe->title);
    log_int(probe, "width", probe->width);
    log_int(probe, "height", probe->height);
    log_bool(probe, "decoration_manager", probe->decoration_manager != NULL);
    log_string(probe, "decoration_requested", probe->decoration_name);
    log_string(probe, "exit_on",
               probe->exit_on == EXIT_ON_NEVER
                   ? "never"
                   : probe->exit_on == EXIT_ON_CLOSE
                         ? "close"
                         : probe->exit_on == EXIT_ON_CLICK
                               ? "click"
                               : "key");
    if (probe->exit_on == EXIT_ON_KEY)
        log_string(probe, "exit_key", probe->exit_key);
    log_bool(probe, "resize_on_configure", probe->resize_on_configure);
    log_bool(probe, "csd_chrome", probe->csd);
    log_uint(probe, "max_frames", probe->max_frames);
    log_bool(probe, "argb8888", probe->argb8888);
    log_uint(probe, "outputs", probe->output_count);
    log_finish(probe);

    return 0;
}

/* ------------------------------------------------------------------ */
/* Optional second toplevel (mixed SSD/CSD child)                     */
/* ------------------------------------------------------------------ */

static void child_commit(struct child_window *child)
{
    if (!child->surface)
        return;

    if (child->current && child->deco_configured) {
        wl_surface_attach(child->surface, child->current->wl, 0, 0);
        wl_surface_damage(child->surface, 0, 0, child->current->width,
                          child->current->height);
        child->attached = true;
    }

    wl_surface_commit(child->surface);
}

static void child_toplevel_handle_configure(void *data,
                                            struct xdg_toplevel *toplevel,
                                            int32_t width, int32_t height,
                                            struct wl_array *states)
{
    struct child_window *child = data;

    UNUSED(toplevel);
    UNUSED(states);

    child->pending_width = width;
    child->pending_height = height;
}

static void child_toplevel_handle_close(void *data,
                                        struct xdg_toplevel *toplevel)
{
    struct child_window *child = data;
    struct probe *probe = child->probe;

    UNUSED(toplevel);

    log_event(probe, "child_close", ",\"title\":\"%s\"", child->title);
    if (probe->exit_on == EXIT_ON_CLOSE)
        request_exit(probe, "close", 0);
}

static const struct xdg_toplevel_listener child_toplevel_listener = {
    .configure = child_toplevel_handle_configure,
    .close = child_toplevel_handle_close,
};

static void child_xdg_surface_handle_configure(void *data,
                                                struct xdg_surface *xdg_surface,
                                                uint32_t serial)
{
    struct child_window *child = data;
    struct probe *probe = child->probe;
    int requested_width = child->pending_width > 0 ? child->pending_width
                                                   : (child->current
                                                          ? child->current->width
                                                          : 480);
    int requested_height = child->pending_height > 0
                               ? child->pending_height
                               : (child->current ? child->current->height
                                                 : 360);
    bool resized = false;

    requested_width = clamp_dimension(requested_width);
    requested_height = clamp_dimension(requested_height);

    if (!child->current || requested_width != child->current->width ||
        requested_height != child->current->height) {
        struct shm_buffer *buffer = create_buffer(
            probe, requested_width, requested_height, !child->ssd);
        struct shm_buffer *old = child->current;

        if (!buffer) {
            request_exit(probe, "buffer_error", 1);
            return;
        }
        child->current = buffer;
        buffer->current = true;
        child->attached = false;
        resized = true;
        if (old) {
            old->current = false;
            if (!old->busy)
                destroy_buffer(probe, old);
        }
    }

    child->width = child->current->width;
    child->height = child->current->height;
    child->configured = true;

    xdg_surface_ack_configure(xdg_surface, serial);
    xdg_surface_set_window_geometry(xdg_surface, 0, 0, child->width,
                                    child->height);
    child_commit(child);

    log_begin(probe, "child_configure");
    log_int(probe, "width", child->width);
    log_int(probe, "height", child->height);
    log_uint(probe, "serial", serial);
    log_bool(probe, "resized", resized);
    log_string(probe, "decoration", child->ssd ? "ssd" : "csd");
    log_finish(probe);

    child->pending_width = 0;
    child->pending_height = 0;
}

static const struct xdg_surface_listener child_xdg_surface_listener = {
    .configure = child_xdg_surface_handle_configure,
};

static void child_decoration_handle_configure(
    void *data, struct zxdg_toplevel_decoration_v1 *decoration, uint32_t mode)
{
    struct child_window *child = data;
    struct probe *probe = child->probe;

    UNUSED(decoration);

    child->deco_configured = true;
    log_begin(probe, "child_decoration_configure");
    log_string(probe, "mode", decoration_mode_name(mode));
    log_uint(probe, "mode_value", mode);
    log_string(probe, "requested", child->ssd ? "server" : "client");
    log_finish(probe);

    if (child->configured && child->current && !child->attached)
        child_commit(child);
}

static const struct zxdg_toplevel_decoration_v1_listener
    child_decoration_listener = {
        .configure = child_decoration_handle_configure,
};

static void child_kde_decoration_handle_mode(
    void *data, struct org_kde_kwin_server_decoration *decoration, uint32_t mode)
{
    struct child_window *child = data;
    struct probe *probe = child->probe;

    UNUSED(decoration);
    child->deco_configured = true;
    log_begin(probe, "child_decoration_configure");
    log_string(probe, "mode", decoration_mode_name(mode));
    log_uint(probe, "mode_value", mode);
    log_string(probe, "requested", child->ssd ? "server" : "client");
    log_string(probe, "source", "kde");
    log_finish(probe);
    if (child->configured && child->current && !child->attached)
        child_commit(child);
}

static const struct org_kde_kwin_server_decoration_listener
    child_kde_decoration_listener = {
        .mode = child_kde_decoration_handle_mode,
};

static void child_surface_handle_enter(void *data, struct wl_surface *surface,
                                       struct wl_output *output)
{
    UNUSED(data);
    UNUSED(surface);
    UNUSED(output);
}

static void child_surface_handle_leave(void *data, struct wl_surface *surface,
                                       struct wl_output *output)
{
    UNUSED(data);
    UNUSED(surface);
    UNUSED(output);
}

static const struct wl_surface_listener child_surface_listener = {
    .enter = child_surface_handle_enter,
    .leave = child_surface_handle_leave,
};

static int create_child_window_named(struct probe *probe,
                                     struct child_window **slot,
                                     const char *title, bool server_side,
                                     bool use_kde)
{
    struct child_window *child = calloc(1, sizeof(*child));

    if (!child)
        return -1;

    child->probe = probe;
    child->title = title;
    child->ssd = server_side;
    child->kde = use_kde;
    child->surface = wl_compositor_create_surface(probe->compositor);
    if (!child->surface)
        goto fail;
    wl_surface_add_listener(child->surface, &child_surface_listener, child);

    child->xdg_surface =
        xdg_wm_base_get_xdg_surface(probe->wm_base, child->surface);
    if (!child->xdg_surface)
        goto fail;
    xdg_surface_add_listener(child->xdg_surface, &child_xdg_surface_listener,
                             child);

    child->toplevel = xdg_surface_get_toplevel(child->xdg_surface);
    if (!child->toplevel)
        goto fail;
    xdg_toplevel_add_listener(child->toplevel, &child_toplevel_listener, child);
    xdg_toplevel_set_title(child->toplevel, title);
    xdg_toplevel_set_app_id(child->toplevel, "org.example.SsdFrameProbeChild");

    if (use_kde && probe->kde_decoration_manager) {
        child->kde_decoration =
            org_kde_kwin_server_decoration_manager_create(
                probe->kde_decoration_manager, child->surface);
        if (!child->kde_decoration)
            goto fail;
        org_kde_kwin_server_decoration_add_listener(
            child->kde_decoration, &child_kde_decoration_listener, child);
        org_kde_kwin_server_decoration_request_mode(
            child->kde_decoration,
            server_side ? ORG_KDE_KWIN_SERVER_DECORATION_MODE_SERVER
                        : ORG_KDE_KWIN_SERVER_DECORATION_MODE_CLIENT);
    } else if (probe->decoration_manager) {
        child->decoration = zxdg_decoration_manager_v1_get_toplevel_decoration(
            probe->decoration_manager, child->toplevel);
        if (!child->decoration)
            goto fail;
        zxdg_toplevel_decoration_v1_add_listener(
            child->decoration, &child_decoration_listener, child);
        zxdg_toplevel_decoration_v1_set_mode(
            child->decoration,
            server_side ? ZXDG_TOPLEVEL_DECORATION_V1_MODE_SERVER_SIDE
                        : ZXDG_TOPLEVEL_DECORATION_V1_MODE_CLIENT_SIDE);
    } else {
        child->deco_configured = true;
    }

    *slot = child;
    wl_surface_commit(child->surface);

    log_begin(probe, "child_ready");
    log_string(probe, "title", title);
    log_string(probe, "decoration", server_side ? "ssd" : "csd");
    log_finish(probe);
    return 0;

fail:
    if (child->toplevel)
        xdg_toplevel_destroy(child->toplevel);
    if (child->xdg_surface)
        xdg_surface_destroy(child->xdg_surface);
    if (child->surface)
        wl_surface_destroy(child->surface);
    free(child);
    return -1;
}

static int create_child_window(struct probe *probe, bool server_side, bool use_kde)
{
    return create_child_window_named(probe, &probe->child, "probe-child",
                                     server_side, use_kde);
}

/* A second ordinary toplevel exists before the drag. `attach` is sent when
 * the drag starts, matching the "move an existing window" protocol flow. */
static int create_detached_window(struct probe *probe)
{
    return create_child_window_named(probe, &probe->detached,
                                     "ssd-toplevel-detached", true, false);
}

static int dispatch_events(struct probe *probe, int timeout_ms)
{
    struct wl_display *display = probe->display;
    struct pollfd descriptor;
    int flush_result;
    int poll_result;

    while (wl_display_prepare_read(display) != 0) {
        if (wl_display_dispatch_pending(display) < 0)
            return -1;
    }

    flush_result = wl_display_flush(display);
    if (flush_result < 0 && errno != EAGAIN) {
        wl_display_cancel_read(display);
        return -1;
    }

    descriptor.fd = wl_display_get_fd(display);
    descriptor.events = POLLIN;
    descriptor.revents = 0;
    if (flush_result < 0)
        descriptor.events |= POLLOUT;

    poll_result = poll(&descriptor, 1, timeout_ms);
    if (poll_result < 0) {
        wl_display_cancel_read(display);
        return errno == EINTR ? 0 : -1;
    }
    if (poll_result == 0) {
        wl_display_cancel_read(display);
        return 0;
    }

    if (descriptor.revents & (POLLIN | POLLHUP | POLLERR)) {
        if (wl_display_read_events(display) < 0)
            return -1;
        if (wl_display_dispatch_pending(display) < 0)
            return -1;
    } else {
        wl_display_cancel_read(display);
    }

    return 0;
}

static int next_timeout_ms(struct probe *probe)
{
    double now = elapsed_ms(probe);
    double timeout = 1000.0;

    if (probe->rename_after_ms >= 0 && !probe->rename_done) {
        double remaining = (double)probe->rename_after_ms - now;
        if (remaining < timeout)
            timeout = remaining;
    }
    if (probe->fullscreen_after_ms >= 0 && !probe->fullscreen_done) {
        double remaining = (double)probe->fullscreen_after_ms - now;
        if (remaining < timeout)
            timeout = remaining;
    }
    if (probe->crash_after_ms >= 0) {
        double remaining = (double)probe->crash_after_ms - now;
        if (remaining < timeout)
            timeout = remaining;
    }
    if (probe->exit_after_ms >= 0) {
        double remaining = (double)probe->exit_after_ms - now;
        if (remaining < timeout)
            timeout = remaining;
    }
    if (probe->child_mode && !probe->child_created &&
        probe->child_after_ms >= 0) {
        double remaining = (double)probe->child_after_ms - now;
        if (remaining < timeout)
            timeout = remaining;
    }

    if (timeout <= 0.0)
        return 0;
    if (timeout > 1000.0)
        return 1000;
    return (int)timeout + 1;
}

static int create_configured_child(struct probe *probe)
{
    if (!probe->child_mode || !*probe->child_mode)
        return 0;
    if (create_child_window(probe, !strcmp(probe->child_mode, "ssd") ||
                                       !strcmp(probe->child_mode, "kde-ssd"),
                            !strncmp(probe->child_mode, "kde-", 4)) != 0) {
        probe->exit_reason = "create_child_error";
        probe->exit_code = 1;
        snprintf(probe->error_detail, sizeof(probe->error_detail),
                 "could not create the second xdg toplevel");
        return -1;
    }
    probe->child_created = true;
    return 0;
}

static void drain_async_dnd_read(struct probe *probe)
{
    ssize_t length;

    if (!probe->dnd_read_pending)
        return;
    while (probe->dnd_read_len + 1 < sizeof(probe->dnd_read_buf)) {
        length = read(probe->dnd_read_fd,
                      probe->dnd_read_buf + probe->dnd_read_len,
                      sizeof(probe->dnd_read_buf) - probe->dnd_read_len - 1);
        if (length > 0) {
            probe->dnd_read_len += (size_t)length;
            continue;
        }
        if (length == 0) {
            probe->dnd_read_buf[probe->dnd_read_len] = '\0';
            close(probe->dnd_read_fd);
            probe->dnd_read_pending = false;
            log_begin(probe, "dnd_data");
            log_string(probe, "mime", probe->dnd_mime);
            log_int(probe, "bytes", (long)probe->dnd_read_len);
            log_string(probe, "text", probe->dnd_read_buf);
            log_finish(probe);
            if (probe->dnd_offer) {
                wl_data_offer_finish(probe->dnd_offer);
                wl_data_offer_destroy(probe->dnd_offer);
                probe->dnd_offer = NULL;
            }
            probe->dnd_accepted = false;
            return;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK)
            return;
        close(probe->dnd_read_fd);
        probe->dnd_read_pending = false;
        return;
    }
}

static void check_timers(struct probe *probe)
{
    double now = elapsed_ms(probe);

    drain_async_dnd_read(probe);

    if (probe->child_mode && !probe->child_created &&
        probe->child_after_ms >= 0 &&
        now >= (double)probe->child_after_ms) {
        if (create_configured_child(probe) != 0)
            request_exit(probe, probe->exit_reason, probe->exit_code);
    }

    if (probe->rename_after_ms >= 0 && !probe->rename_done &&
        now >= (double)probe->rename_after_ms) {
        probe->rename_done = true;
        probe->title = probe->new_title;
        if (probe->toplevel)
            xdg_toplevel_set_title(probe->toplevel, probe->new_title);
        log_begin(probe, "rename");
        log_string(probe, "title", probe->new_title);
        log_finish(probe);
        commit_surface(probe);
    }

    if (probe->fullscreen_after_ms >= 0 && !probe->fullscreen_done &&
        now >= (double)probe->fullscreen_after_ms) {
        probe->fullscreen_done = true;
        if (probe->toplevel)
            xdg_toplevel_set_fullscreen(probe->toplevel, NULL);
        log_event(probe, "fullscreen", "");
        commit_surface(probe);
    }

    if (probe->crash_after_ms >= 0 &&
        now >= (double)probe->crash_after_ms) {
        log_event(probe, "crash", ",\"signal\":\"SIGSEGV\"");
        if (probe->log)
            fflush(probe->log);
        raise(SIGSEGV);
        _exit(1);
    }

    if (probe->exit_after_ms >= 0 &&
        now >= (double)probe->exit_after_ms) {
        request_exit(probe, "timeout", 0);
    }
}

static void run_loop(struct probe *probe)
{
    probe->running = true;

    while (probe->running) {
        if (dispatch_events(probe, next_timeout_ms(probe)) < 0) {
            request_exit(probe, "protocol_error", 1);
            if (!probe->error_detail[0])
                snprintf(probe->error_detail, sizeof(probe->error_detail),
                         "wayland dispatch: %s", strerror(errno));
            break;
        }
        check_timers(probe);
    }
}

static void destroy_child_window(struct child_window **slot)
{
    struct child_window *child = *slot;

    if (!child)
        return;
    if (child->decoration)
        zxdg_toplevel_decoration_v1_destroy(child->decoration);
    if (child->kde_decoration)
        org_kde_kwin_server_decoration_destroy(child->kde_decoration);
    if (child->toplevel)
        xdg_toplevel_destroy(child->toplevel);
    if (child->xdg_surface)
        xdg_surface_destroy(child->xdg_surface);
    if (child->surface)
        wl_surface_destroy(child->surface);
    free(child);
    *slot = NULL;
}

static void cleanup(struct probe *probe)
{
    struct shm_buffer *buffer;

    if (probe->frame_cb) {
        wl_callback_destroy(probe->frame_cb);
        probe->frame_cb = NULL;
    }

    destroy_child_window(&probe->child);
    destroy_child_window(&probe->detached);

    if (probe->popup_object)
        xdg_popup_destroy(probe->popup_object);
    if (probe->popup_xdg_surface)
        xdg_surface_destroy(probe->popup_xdg_surface);
    if (probe->popup_surface)
        wl_surface_destroy(probe->popup_surface);

    if (probe->decoration)
        zxdg_toplevel_decoration_v1_destroy(probe->decoration);
    if (probe->toplevel)
        xdg_toplevel_destroy(probe->toplevel);
    if (probe->xdg_surface)
        xdg_surface_destroy(probe->xdg_surface);
    if (probe->surface)
        wl_surface_destroy(probe->surface);

    while ((buffer = probe->buffers) != NULL)
        destroy_buffer(probe, buffer);

    if (probe->pointer)
        wl_proxy_destroy((struct wl_proxy *)probe->pointer);
    if (probe->keyboard)
        wl_proxy_destroy((struct wl_proxy *)probe->keyboard);
    if (probe->seat)
        wl_proxy_destroy((struct wl_proxy *)probe->seat);
    if (probe->output)
        wl_proxy_destroy((struct wl_proxy *)probe->output);

    if (probe->kde_decoration)
        org_kde_kwin_server_decoration_destroy(probe->kde_decoration);
    if (probe->decoration_manager)
        zxdg_decoration_manager_v1_destroy(probe->decoration_manager);
    if (probe->kde_decoration_manager)
        org_kde_kwin_server_decoration_manager_destroy(
            probe->kde_decoration_manager);
    if (probe->wm_base)
        xdg_wm_base_destroy(probe->wm_base);
    if (probe->shm)
        wl_shm_destroy(probe->shm);
    if (probe->compositor)
        wl_compositor_destroy(probe->compositor);
    if (probe->registry)
        wl_registry_destroy(probe->registry);

    if (probe->aux_registry)
        wl_registry_destroy(probe->aux_registry);
    if (probe->aux_display) {
        wl_display_flush(probe->aux_display);
        wl_display_disconnect(probe->aux_display);
        probe->aux_display = NULL;
    }

    if (probe->display) {
        wl_display_flush(probe->display);
        wl_display_disconnect(probe->display);
        probe->display = NULL;
    }

    if (probe->xkb_state)
        xkb_state_unref(probe->xkb_state);
    if (probe->xkb_keymap)
        xkb_keymap_unref(probe->xkb_keymap);
    if (probe->keymap_map)
        munmap(probe->keymap_map, probe->keymap_size);
    if (probe->xkb_context)
        xkb_context_unref(probe->xkb_context);
}

static int config_error(struct probe *probe, const char *message)
{
    fprintf(stderr, "client-probe: %s\n", message);
    snprintf(probe->error_detail, sizeof(probe->error_detail), "%s", message);
    probe->exit_reason = "config_error";
    probe->exit_code = 2;
    return 2;
}

/* ------------------------------------------------------------------ */
/* main                                                               */
/* ------------------------------------------------------------------ */

int main(void)
{
    struct probe probe;
    const char *log_path;
    const char *exit_on;
    const char *decoration;
    long parsed;
    int result;

    memset(&probe, 0, sizeof(probe));
    clock_gettime(CLOCK_MONOTONIC, &probe.start);
    signal(SIGPIPE, SIG_IGN);

    log_path = getenv("SSD_FRAME_PROBE_LOG");
    if (!log_path || !*log_path) {
        fprintf(stderr,
                "client-probe: SSD_FRAME_PROBE_LOG is required (JSONL path)\n");
        return 2;
    }

    probe.log = fopen(log_path, "a");
    if (!probe.log) {
        fprintf(stderr, "client-probe: cannot open %s: %s\n", log_path,
                strerror(errno));
        return 2;
    }

    probe.width = env_dimension("WIDTH", DEFAULT_WIDTH);
    probe.height = env_dimension("HEIGHT", DEFAULT_HEIGHT);
    probe.app_id = env_string("SSD_FRAME_PROBE_APP_ID", DEFAULT_APP_ID);
    probe.title = env_string("SSD_FRAME_PROBE_TITLE", DEFAULT_TITLE);
    probe.new_title = env_string("SSD_FRAME_PROBE_NEW_TITLE", DEFAULT_NEW_TITLE);
    probe.resize_on_configure =
        env_flag("SSD_FRAME_PROBE_RESIZE_ON_CONFIGURE", true);
    probe.exit_after_ms = env_nonnegative("SSD_FRAME_PROBE_EXIT_AFTER_MS", -1);
    probe.crash_after_ms = env_nonnegative("SSD_FRAME_PROBE_CRASH_AFTER_MS", -1);
    probe.rename_after_ms =
        env_nonnegative("SSD_FRAME_PROBE_RENAME_AFTER_MS", -1);
    probe.fullscreen_after_ms =
        env_nonnegative("SSD_FRAME_PROBE_FULLSCREEN_AFTER_MS", -1);

    if (getenv("SSD_FRAME_PROBE_MAX_FRAMES") &&
        parse_long(getenv("SSD_FRAME_PROBE_MAX_FRAMES"), &parsed) &&
        parsed >= 0)
        probe.max_frames = (unsigned int)parsed;

    probe.latency_max = (unsigned int)env_nonnegative("SSD_FRAME_PROBE_LATENCY", 0);
    probe.partial_damage = env_flag("SSD_FRAME_PROBE_PARTIAL_DAMAGE", false);

    probe.marker_global = getenv("SSD_FRAME_PROBE_MARKER_GLOBAL");
    if (probe.marker_global && !*probe.marker_global)
        probe.marker_global = NULL;
    probe.dnd = env_flag("SSD_FRAME_PROBE_DND", false);
    probe.toplevel_drag_enabled = env_flag("SSD_FRAME_PROBE_TOPLEVEL_DRAG", false);
    probe.toplevel_drag_detach =
        env_flag("SSD_FRAME_PROBE_TOPLEVEL_DRAG_DETACH", false);
    if (probe.toplevel_drag_detach)
        probe.toplevel_drag_enabled = true;
    /* A toplevel-drag test also needs the data device and a destination for
     * the same-client drop, so enable the ordinary DnD plumbing too. */
    if (probe.toplevel_drag_enabled)
        probe.dnd = true;
    probe.dnd_source_enabled = env_flag("SSD_FRAME_PROBE_DND_SOURCE", false);
    if (probe.dnd_source_enabled)
        probe.dnd = true;
    probe.dnd_source_mime =
        env_string("SSD_FRAME_PROBE_DND_MIME", "text/plain;charset=utf-8");
    probe.text_input_enabled = env_flag("SSD_FRAME_PROBE_TEXT_INPUT", false);
    probe.text_input_v2 = env_flag("SSD_FRAME_PROBE_TEXT_INPUT_V2", false);
    probe.aux_connection = env_flag("SSD_FRAME_PROBE_AUX_CONNECTION", false);
    probe.session_enabled = env_flag("SSD_FRAME_PROBE_SESSION", false);
    probe.session_request_id =
        env_string("SSD_FRAME_PROBE_SESSION_ID", "");
    if (probe.session_request_id && *probe.session_request_id) {
        probe.session_enabled = true;
        snprintf(probe.session_id, sizeof(probe.session_id), "%s",
                 probe.session_request_id);
    }
    probe.session_name =
        env_string("SSD_FRAME_PROBE_TOPLEVEL_NAME", "main");
    probe.tablet_enabled = env_flag("SSD_FRAME_PROBE_TABLET", false);
    probe.bind_color_manager = env_flag("SSD_FRAME_PROBE_COLOR_MANAGER", false);
    probe.bind_commit_timing = env_flag("SSD_FRAME_PROBE_COMMIT_TIMING", false);
    probe.csd = env_flag("SSD_FRAME_PROBE_CSD", false);
    if (probe.csd && !getenv("SSD_FRAME_PROBE_DECORATION"))
        decoration = "client";
    else
        decoration = env_string("SSD_FRAME_PROBE_DECORATION", "server");
    if (!strcmp(decoration, "server") || !strcmp(decoration, "kde-server")) {
        probe.decoration_request = DECORATION_SERVER;
        probe.use_kde = !strcmp(decoration, "kde-server");
    } else if (!strcmp(decoration, "client") ||
               !strcmp(decoration, "kde-client")) {
        probe.decoration_request = DECORATION_CLIENT;
        probe.use_kde = !strcmp(decoration, "kde-client");
    } else if (!strcmp(decoration, "none")) {
        probe.decoration_request = DECORATION_NONE;
    } else {
        result = config_error(&probe,
                              "SSD_FRAME_PROBE_DECORATION must be server, "
                              "client, kde-server, kde-client or none");
        log_exit(&probe);
        fclose(probe.log);
        return result;
    }
    probe.decoration_name = decoration;
    probe.cursor_shape = getenv("SSD_FRAME_PROBE_CURSOR_SHAPE");
    if (probe.cursor_shape && *probe.cursor_shape &&
        cursor_shape_value(probe.cursor_shape) == 0) {
        result = config_error(&probe,
                              "SSD_FRAME_PROBE_CURSOR_SHAPE is not a known "
                              "cursor shape name or value");
        log_exit(&probe);
        fclose(probe.log);
        return result;
    }
    probe.popup = env_flag("SSD_FRAME_PROBE_POPUP", false);
    probe.child_mode = getenv("SSD_FRAME_PROBE_CHILD");
    probe.child_after_ms = env_nonnegative("SSD_FRAME_PROBE_CHILD_DELAY_MS", -1);
    if (probe.child_mode && *probe.child_mode &&
        strcmp(probe.child_mode, "csd") && strcmp(probe.child_mode, "ssd") &&
        strcmp(probe.child_mode, "kde-csd") &&
        strcmp(probe.child_mode, "kde-ssd")) {
        result = config_error(&probe,
                              "SSD_FRAME_PROBE_CHILD must be csd, ssd, "
                              "kde-csd or kde-ssd");
        log_exit(&probe);
        fclose(probe.log);
        return result;
    }

    exit_on = env_string("SSD_FRAME_PROBE_EXIT_ON", "never");
    if (!strcmp(exit_on, "never")) {
        probe.exit_on = EXIT_ON_NEVER;
    } else if (!strcmp(exit_on, "close")) {
        probe.exit_on = EXIT_ON_CLOSE;
    } else if (!strcmp(exit_on, "click")) {
        probe.exit_on = EXIT_ON_CLICK;
    } else if (!strncmp(exit_on, "key:", 4) && exit_on[4] != '\0') {
        probe.exit_on = EXIT_ON_KEY;
        probe.exit_key = exit_on + 4;
    } else {
        result = config_error(&probe,
                              "SSD_FRAME_PROBE_EXIT_ON must be close, click, "
                              "key:KEY or never");
        log_exit(&probe);
        fclose(probe.log);
        return result;
    }

    probe.xkb_context = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
    if (!probe.xkb_context) {
        result = config_error(&probe, "xkb_context_new failed");
        log_exit(&probe);
        fclose(probe.log);
        return result;
    }

    result = connect_display(&probe);
    if (result != 0) {
        probe.exit_reason = result == -2 ? "missing_globals" : "connect_error";
        probe.exit_code = 1;
        if (result == -2)
            snprintf(probe.error_detail, sizeof(probe.error_detail),
                     "required globals missing (compositor=%s shm=%s "
                     "xdg_wm_base=%s)",
                     probe.compositor ? "yes" : "no",
                     probe.shm ? "yes" : "no",
                     probe.wm_base ? "yes" : "no");
        else
            snprintf(probe.error_detail, sizeof(probe.error_detail),
                     "wl_display_connect/roundtrip failed: %s", strerror(errno));
        goto finish;
    }

    if (connect_aux_display(&probe) != 0) {
        probe.exit_reason = "connect_error";
        probe.exit_code = 1;
        snprintf(probe.error_detail, sizeof(probe.error_detail),
                 "aux wl_display_connect/roundtrip failed: %s",
                 strerror(errno));
        goto finish;
    }

    if (env_flag("SSD_FRAME_PROBE_XDG_OUTPUT", false))
        create_xdg_output(&probe);

    if (create_window(&probe) != 0) {
        probe.exit_reason = "create_window_error";
        probe.exit_code = 1;
        snprintf(probe.error_detail, sizeof(probe.error_detail),
                 "could not create xdg toplevel");
        goto finish;
    }

    if (probe.toplevel_drag_detach && create_detached_window(&probe) != 0) {
        probe.exit_reason = "create_detached_error";
        probe.exit_code = 1;
        snprintf(probe.error_detail, sizeof(probe.error_detail),
                 "could not create the detached xdg toplevel");
        goto finish;
    }

    if (env_flag("SSD_FRAME_PROBE_PRESENTATION", false))
        request_presentation_feedback(&probe);

    if (probe.child_mode && *probe.child_mode && probe.child_after_ms < 0 &&
        create_configured_child(&probe) != 0)
        goto finish;

    run_loop(&probe);

finish:
    if (probe.display) {
        int display_error = wl_display_get_error(probe.display);

        if (display_error != 0) {
            if (display_error == EPROTO) {
                const struct wl_interface *interface = NULL;
                uint32_t id = 0;

                probe.protocol_code = wl_display_get_protocol_error(
                    probe.display, &interface, &id);
                probe.protocol_interface =
                    interface ? interface->name : "unknown";
                probe.protocol_id = id;
                if (probe.exit_code == 0) {
                    probe.exit_code = 1;
                    probe.exit_reason = "protocol_error";
                }
            } else if (probe.exit_code == 0) {
                probe.exit_code = 1;
                probe.exit_reason = "display_error";
                snprintf(probe.error_detail, sizeof(probe.error_detail),
                         "display error: %s", strerror(display_error));
            }
        }
    }

    log_exit(&probe);
    cleanup(&probe);

    if (probe.log) {
        fflush(probe.log);
        fclose(probe.log);
        probe.log = NULL;
    }

    return probe.exit_code;
}
