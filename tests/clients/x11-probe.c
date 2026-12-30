/*
 * x11-probe - deterministic X11 client for the XWayland SSD takeover tests.
 *
 * Creates one top-level window with a solid background, sets its title,
 * WM_CLASS and optional geometry/size hints before mapping, and optionally
 * requests client-side decorations through _MOTIF_WM_HINTS and
 * _GTK_FRAME_EXTENTS. SIGUSR1 toggles the client's _MOTIF_WM_HINTS between
 * decorated (decorations=1) and undecorated (decorations=0) so the runtime
 * release/reacquire paths can be driven without an external tool.
 *
 * Options:
 *   --title TITLE              window title (default: x11-probe)
 *   --class CLASS              WM_CLASS class (default: org.example.X11Probe)
 *   --instance INSTANCE        WM_CLASS instance (default: x11-probe)
 *   --geometry WxH+X+Y         initial size and position (default: 420x280+120+140)
 *   --min-size WxH             WM_NORMAL_HINTS minimum size
 *   --max-size WxH             WM_NORMAL_HINTS maximum size
 *   --decorated                start as an SSD client with no motif hints (default)
 *   --motif-decorated          start with explicit decorated _MOTIF_WM_HINTS
 *                              (FUNCTIONS|DECORATIONS flags, functions and
 *                              decorations bits set)
 *   --undecorated              start with _MOTIF_WM_HINTS decorations=0
 *   --motif-raw W0,...,W4      set exact five 32-bit _MOTIF_WM_HINTS words
 *   --backup-raw W0,...,Wn     write _WINDOW_TWEAKS_ORIG_MOTIF (1-16 words)
 *   --tag VALUE                write _NET_WM_WINDOW_TAG as STRING
 *   --frame-extents L,R,T,B    write _GTK_FRAME_EXTENTS for a CSD-style client
 *   --input-rect X,Y,W,H       add a custom ShapeInput rectangle before mapping
 *                              (repeatable for irregular shapes)
 *   --skip-taskbar             set _NET_WM_STATE_SKIP_TASKBAR before mapping
 *   --override-redirect        create an override-redirect window
 *   --dialog                   set _NET_WM_WINDOW_TYPE_DIALOG before mapping
 *   --modal                    set _NET_WM_STATE_MODAL before mapping
 *   --transient-for XID        set WM_TRANSIENT_FOR to XID before mapping
 *   --withdrawn                create the window and properties without mapping
 *   --second-window            also map a second toplevel in the same process
 *   --second-title TITLE       second window title (default: x11-probe-second)
 *   --second-class CLASS       second window WM_CLASS class
 *                              (default: org.example.X11ProbeSecond)
 *   --second-instance INSTANCE second window WM_CLASS instance
 *                              (default: x11-probe-second)
 *   --second-geometry WxH+X+Y  second window size and position
 *                              (default: 220x150+640+360)
 *   --retitle TITLE            SIGURG runtime title replacement
 *   --reclass CLASS            SIGURG runtime WM_CLASS class replacement
 *
 * Signals:
 *   SIGUSR1  toggle _MOTIF_WM_HINTS decorated/undecorated and log the state
 *   SIGUSR2  dump _MOTIF_WM_HINTS, _NET_WM_WINDOW_TAG, the backup property,
 *            skip-taskbar state and mapped state
 *   SIGWINCH delete _NET_WM_WINDOW_TAG (for backup recovery tests)
 *   SIGHUP   unmap/withdraw the window and log x11-probe withdrawn
 *   SIGALRM  map/remap the window and log x11-probe remapped
 *   SIGURG   apply --retitle/--reclass title and WM_CLASS changes
 *   SIGTERM / SIGINT  exit cleanly
 *
 * Stdout events:
 *   x11-probe ready xid=0x...
 *   x11-probe second xid=0x...  (when --second-window is used)
 *   x11-probe hints=decorated|undecorated decorations=0|1
 *   x11-probe state motif=... tag=... backup=... input_shape=...
 *                   skip_taskbar=0|1 mapped=0|1
 *   x11-probe tag-deleted
 *   x11-probe withdrawn
 *   x11-probe remapped
 *   x11-probe renamed title=... class=...
 *   x11-probe closing          (after WM_DELETE_WINDOW)
 *
 * Build with tests/build-x11-probe.sh.
 */
#define _POSIX_C_SOURCE 200809L

#include <X11/Xatom.h>
#include <X11/Xlib.h>
 #include <X11/Xutil.h>
 #include <X11/extensions/shape.h>
 #include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <unistd.h>

#define DEFAULT_WIDTH 420
#define DEFAULT_HEIGHT 280
#define DEFAULT_X 120
#define DEFAULT_Y 140
#define BACKGROUND_RED 0x24
#define BACKGROUND_GREEN 0x34
#define BACKGROUND_BLUE 0x47
#define MWM_HINTS_FUNCTIONS (1UL << 0)
#define MWM_HINTS_DECORATIONS (1UL << 1)
/* Explicit decorated client hints: distinct non-zero words so a restore can
 * be compared byte-for-byte. Mutter only tests the decoration flag. */
#define ORIGINAL_MOTIF_FLAGS (MWM_HINTS_FUNCTIONS | MWM_HINTS_DECORATIONS)
#define ORIGINAL_MOTIF_FUNCTIONS 0x3eUL
 #define ORIGINAL_MOTIF_DECORATIONS 0x1fUL
 #define MAX_INPUT_RECTS 16

static int signal_fds[2] = {-1, -1};

static void handle_signal(int signo) {
    int saved_errno = errno;
    unsigned char byte = (unsigned char)signo;
    ssize_t ignored = write(signal_fds[1], &byte, 1);
    (void)ignored;
    errno = saved_errno;
}

typedef struct {
    Display *dpy;
    Window win;
    Atom motif_hints;
    Atom tag;
    Atom backup;
    Atom input_shape;
    Atom net_wm_opaque_region;
    Atom bounding_shape;
    Atom opaque_backup;
    Atom wm_delete_window;
    Atom net_wm_state;
    Atom net_wm_state_skip_taskbar;
    Atom net_wm_name;
    Atom utf8_string;
    const char *instance;
    const char *retitle;
    const char *reclass;
    int decorated;
    int mapped;
    int depth;
} Probe;

static void usage(FILE *stream) {
    fprintf(stream,
        "usage: x11-probe [--title TITLE] [--class CLASS] [--instance INSTANCE]\n"
        "                  [--geometry WxH+X+Y] [--min-size WxH] [--max-size WxH]\n"
        "                  [--decorated|--undecorated|--motif-decorated]\n"
        "                  [--motif-raw W0,...,W4] [--backup-raw W0,...,Wn]\n"
        "                  [--tag VALUE] [--frame-extents L,R,T,B]\n"
        "                  [--input-rect X,Y,W,H]... [--bounding-rect X,Y,W,H]...\n"
        "                  [--opaque-rect X,Y,W,H]... [--argb]\n"
        "                  [--skip-taskbar] [--override-redirect] [--dialog]\n"
        "                  [--modal] [--transient-for XID] [--withdrawn]\n"
        "                  [--second-window] [--second-title TITLE]\n"
        "                  [--second-class CLASS] [--second-instance INSTANCE]\n"
        "                  [--second-geometry WxH+X+Y]\n"
        "                  [--retitle TITLE] [--reclass CLASS]\n");
}

static int parse_size(const char *text, int *width, int *height) {
    int w = 0;
    int h = 0;
    int consumed = 0;
    if (sscanf(text, "%dx%d%n", &w, &h, &consumed) != 2 ||
        text[consumed] != '\0' || w <= 0 || h <= 0)
        return -1;
    *width = w;
    *height = h;
    return 0;
}

static int parse_geometry(const char *text, int *x, int *y, int *width,
    int *height) {
    int w = 0;
    int h = 0;
    int px = 0;
    int py = 0;
    int consumed = 0;
    char xs = 0;
    char ys = 0;
    if (sscanf(text, "%dx%d%c%d%c%d%n", &w, &h, &xs, &px, &ys, &py,
        &consumed) != 6 || text[consumed] != '\0' ||
        (xs != '+' && xs != '-') || (ys != '+' && ys != '-') ||
        w <= 0 || h <= 0)
        return -1;
    if (xs == '-')
        px = -px;
    if (ys == '-')
        py = -py;
    *x = px;
    *y = py;
    *width = w;
    *height = h;
    return 0;
}

static int parse_extents(const char *text, int extents[4]) {
    int values[4] = {0, 0, 0, 0};
    int consumed = 0;
    if (sscanf(text, "%d,%d,%d,%d%n", &values[0], &values[1], &values[2],
        &values[3], &consumed) != 4 || text[consumed] != '\0')
        return -1;
    for (int i = 0; i < 4; i++) {
        if (values[i] < 0)
            return -1;
    }
    memcpy(extents, values, sizeof(values));
    return 0;
}

static int parse_words(const char *text, unsigned long *words, int max,
    int *count) {
    char *copy = strdup(text);
    if (!copy)
        return -1;
    int n = 0;
    int status = 0;
    char *save = NULL;
    for (char *token = strtok_r(copy, ",", &save); token;
        token = strtok_r(NULL, ",", &save)) {
        if (n >= max) {
            status = -1;
            break;
        }
        char *end = NULL;
        errno = 0;
        unsigned long value = strtoul(token, &end, 0);
        if (errno != 0 || end == token || *end != '\0' ||
            value > 0xffffffffUL) {
            status = -1;
            break;
        }
        words[n++] = value;
    }
    free(copy);
    if (status != 0 || n == 0)
        return -1;
    *count = n;
    return 0;
}

static void write_motif_words(Probe *probe, const unsigned long hints[5]) {
    XChangeProperty(probe->dpy, probe->win, probe->motif_hints,
        probe->motif_hints, 32, PropModeReplace,
        (const unsigned char *)hints, 5);
    XFlush(probe->dpy);
}

static void write_motif_hints(Probe *probe, int decorated) {
    unsigned long hints[5] = {
        MWM_HINTS_DECORATIONS,
        0,
        decorated ? 1UL : 0UL,
        0,
        0,
    };
    write_motif_words(probe, hints);
}

static void write_original_motif_hints(Probe *probe) {
    unsigned long hints[5] = {
        ORIGINAL_MOTIF_FLAGS,
        ORIGINAL_MOTIF_FUNCTIONS,
        ORIGINAL_MOTIF_DECORATIONS,
        0,
        0,
    };
    write_motif_words(probe, hints);
}

static void write_backup_words(Probe *probe, const unsigned long *words,
    int count) {
    XChangeProperty(probe->dpy, probe->win, probe->backup, XA_CARDINAL, 32,
        PropModeReplace, (const unsigned char *)words, count);
    XFlush(probe->dpy);
}

static void write_tag_property(Probe *probe, const char *tag) {
    XChangeProperty(probe->dpy, probe->win, probe->tag, XA_STRING, 8,
        PropModeReplace, (const unsigned char *)tag, (int)strlen(tag));
    XFlush(probe->dpy);
}

/* Read one property into Xlib-allocated data; NULL when absent/empty. */
static unsigned char *read_property(Probe *probe, Atom property, int *format,
    unsigned long *nitems) {
    Atom actual_type = None;
    int actual_format = 0;
    unsigned long count = 0;
    unsigned long bytes_after = 0;
    unsigned char *data = NULL;
    *format = 0;
    *nitems = 0;
    int status = XGetWindowProperty(probe->dpy, probe->win, property, 0, 64,
        False, AnyPropertyType, &actual_type, &actual_format, &count,
        &bytes_after, &data);
    if (status != Success || actual_type == None || data == NULL || count == 0) {
        if (data)
            XFree(data);
        return NULL;
    }
    *format = actual_format;
    *nitems = count;
    return data;
}

static void print_words(const unsigned char *data, unsigned long nitems) {
    const long *words = (const long *)data;
    for (unsigned long i = 0; i < nitems; i++) {
        /* Xlib sign-extends 32-bit format values into long; print the word. */
        unsigned long word = (unsigned long)words[i] & 0xffffffffUL;
        printf("%s0x%lx", i ? "," : "", word);
    }
}

static void print_tag(const unsigned char *data, unsigned long nitems) {
    for (unsigned long i = 0; i < nitems; i++) {
        unsigned char c = data[i];
        if (c >= 32 && c < 127)
            putchar(c);
        else
            printf("\\x%02x", c);
    }
}

/* Log the helper-visible properties so tests can read this window's state
 * without xprop and without scanning other windows. */
static void dump_state(Probe *probe) {
    int format = 0;
    unsigned long nitems = 0;
    printf("x11-probe state");

    unsigned char *data = read_property(probe, probe->motif_hints, &format,
        &nitems);
    if (!data)
        printf(" motif=absent");
    else if (format != 32)
        printf(" motif=invalid");
    else {
        printf(" motif=");
        print_words(data, nitems);
    }
    if (data)
        XFree(data);

    data = read_property(probe, probe->tag, &format, &nitems);
    if (!data)
        printf(" tag=absent");
    else if (format != 8)
        printf(" tag=invalid");
    else {
        printf(" tag=");
        print_tag(data, nitems);
    }
    if (data)
        XFree(data);

    data = read_property(probe, probe->backup, &format, &nitems);
    if (!data)
        printf(" backup=absent");
    else if (format != 32)
        printf(" backup=invalid");
    else {
        printf(" backup=");
        print_words(data, nitems);
    }
    if (data)
        XFree(data);

    data = read_property(probe, probe->input_shape, &format, &nitems);
    if (!data)
        printf(" input_shape=absent");
    else if (format != 32)
        printf(" input_shape=invalid");
    else {
        printf(" input_shape=");
        print_words(data, nitems);
    }
    if (data)
        XFree(data);

    int skip_taskbar = 0;
    data = read_property(probe, probe->net_wm_state, &format, &nitems);
    if (data && format == 32) {
        const long *states = (const long *)data;
        for (unsigned long i = 0; i < nitems; i++) {
            unsigned long atom = (unsigned long)states[i] & 0xffffffffUL;
            if (atom == probe->net_wm_state_skip_taskbar) {
                skip_taskbar = 1;
                break;
            }
        }
    }
    if (data)
        XFree(data);

    int shape_count = 0;
    int shape_ordering = 0;
    XRectangle *shape_rects = XShapeGetRectangles(probe->dpy, probe->win,
        ShapeInput, &shape_count, &shape_ordering);
    printf(" shape_region=");
    if (!shape_rects)
        printf("error");
    else {
        printf("%d", shape_count);
        for (int i = 0; i < shape_count; i++)
            printf("%s%d,%d,%u,%u", i ? ";" : ":", shape_rects[i].x,
                shape_rects[i].y, shape_rects[i].width, shape_rects[i].height);
        XFree(shape_rects);
    }

    int bound_count = 0;
    int bound_ordering = 0;
    XRectangle *bound_rects = XShapeGetRectangles(probe->dpy, probe->win,
        ShapeBounding, &bound_count, &bound_ordering);
    printf(" bounding_region=");
    if (!bound_rects)
        printf("error");
    else {
        printf("%d", bound_count);
        for (int i = 0; i < bound_count; i++)
            printf("%s%d,%d,%u,%u", i ? ";" : ":", bound_rects[i].x,
                bound_rects[i].y, bound_rects[i].width, bound_rects[i].height);
        XFree(bound_rects);
    }

    data = read_property(probe, probe->net_wm_opaque_region, &format,
        &nitems);
    if (!data)
        printf(" opaque_region=absent");
    else if (format != 32 || nitems % 4 != 0)
        printf(" opaque_region=invalid");
    else {
        printf(" opaque_region=");
        print_words(data, nitems);
    }
    if (data)
        XFree(data);

    data = read_property(probe, probe->bounding_shape, &format, &nitems);
    if (!data)
        printf(" bounding_backup=absent");
    else if (format != 32)
        printf(" bounding_backup=invalid");
    else {
        printf(" bounding_backup=");
        print_words(data, nitems);
    }
    if (data)
        XFree(data);

    data = read_property(probe, probe->opaque_backup, &format, &nitems);
    if (!data)
        printf(" opaque_backup=absent");
    else if (format != 32)
        printf(" opaque_backup=invalid");
    else {
        printf(" opaque_backup=");
        print_words(data, nitems);
    }
    if (data)
        XFree(data);

    printf(" depth=%d skip_taskbar=%d mapped=%d\n", probe->depth,
        skip_taskbar, probe->mapped);
    fflush(stdout);
}

static void delete_tag(Probe *probe) {
    XDeleteProperty(probe->dpy, probe->win, probe->tag);
    XFlush(probe->dpy);
    printf("x11-probe tag-deleted\n");
    fflush(stdout);
}

static void handle_signals(Probe *probe, int *running) {
    unsigned char signals[64];
    for (;;) {
        ssize_t count = read(signal_fds[0], signals, sizeof(signals));
        if (count < 0) {
            if (errno == EINTR)
                continue;
            return;
        }
        if (count == 0)
            return;
        for (ssize_t i = 0; i < count; i++) {
            if (signals[i] == SIGUSR1) {
                probe->decorated = !probe->decorated;
                write_motif_hints(probe, probe->decorated);
                printf("x11-probe hints=%s decorations=%d\n",
                    probe->decorated ? "decorated" : "undecorated",
                    probe->decorated ? 1 : 0);
                fflush(stdout);
            } else if (signals[i] == SIGUSR2) {
                dump_state(probe);
            } else if (signals[i] == SIGWINCH) {
                delete_tag(probe);
            } else if (signals[i] == SIGHUP) {
                XUnmapWindow(probe->dpy, probe->win);
                XSync(probe->dpy, False);
                probe->mapped = 0;
                printf("x11-probe withdrawn\n");
                fflush(stdout);
            } else if (signals[i] == SIGALRM) {
                XMapWindow(probe->dpy, probe->win);
                XSync(probe->dpy, False);
                probe->mapped = 1;
                printf("x11-probe remapped\n");
                fflush(stdout);
            } else if (signals[i] == SIGURG) {
                if (probe->retitle) {
                    XStoreName(probe->dpy, probe->win, probe->retitle);
                    XChangeProperty(probe->dpy, probe->win, probe->net_wm_name,
                        probe->utf8_string, 8, PropModeReplace,
                        (const unsigned char *)probe->retitle,
                        (int)strlen(probe->retitle));
                }
                if (probe->reclass) {
                    XClassHint hint = {
                        .res_name = (char *)(probe->instance ?
                            probe->instance : "x11-probe"),
                        .res_class = (char *)probe->reclass,
                    };
                    XSetClassHint(probe->dpy, probe->win, &hint);
                }
                XSync(probe->dpy, False);
                printf("x11-probe renamed title=%s class=%s\n",
                    probe->retitle ? probe->retitle : "(unchanged)",
                    probe->reclass ? probe->reclass : "(unchanged)");
                fflush(stdout);
            } else if (signals[i] == SIGTERM || signals[i] == SIGINT) {
                *running = 0;
            }
        }
    }
}

static int setup_signals(void) {
    if (pipe(signal_fds) != 0)
        return -1;
    for (int i = 0; i < 2; i++) {
        int flags = fcntl(signal_fds[i], F_GETFL, 0);
        if (flags < 0 ||
            fcntl(signal_fds[i], F_SETFL, flags | O_NONBLOCK) < 0)
            return -1;
    }
    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_handler = handle_signal;
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGUSR1, &action, NULL) != 0 ||
        sigaction(SIGUSR2, &action, NULL) != 0 ||
        sigaction(SIGWINCH, &action, NULL) != 0 ||
        sigaction(SIGHUP, &action, NULL) != 0 ||
        sigaction(SIGALRM, &action, NULL) != 0 ||
        sigaction(SIGURG, &action, NULL) != 0 ||
        sigaction(SIGTERM, &action, NULL) != 0 ||
        sigaction(SIGINT, &action, NULL) != 0)
        return -1;
    return 0;
}

int main(int argc, char **argv) {
    const char *title = "x11-probe";
    const char *wm_class = "org.example.X11Probe";
    const char *instance = "x11-probe";
    int x = DEFAULT_X;
    int y = DEFAULT_Y;
    int width = DEFAULT_WIDTH;
    int height = DEFAULT_HEIGHT;
    int min_width = 0;
    int min_height = 0;
    int max_width = 0;
    int max_height = 0;
    int frame_extents[4] = {0, 0, 0, 0};
    int has_frame_extents = 0;
    int input_rects[MAX_INPUT_RECTS][4] = {{0}};
    int input_rect_count = 0;
    int bounding_rects[MAX_INPUT_RECTS][4] = {{0}};
    int bounding_rect_count = 0;
    int opaque_rects[MAX_INPUT_RECTS][4] = {{0}};
    int opaque_rect_count = 0;
    int argb = 0;
    int decorated = 1;
    int initial_motif = 0; /* 0 absent, 1 undecorated, 2 explicit decorated */
    int skip_taskbar = 0;
    int override_redirect = 0;
    int dialog = 0;
    int modal = 0;
    int withdrawn = 0;
    Window transient_for = 0;
    unsigned long raw_motif[5] = {0, 0, 0, 0, 0};
    int has_raw_motif = 0;
    unsigned long backup_words[16] = {0};
    int backup_count = 0;
    int has_backup_raw = 0;
    const char *tag_value = NULL;
    const char *retitle = NULL;
    const char *reclass = NULL;
    int second_window = 0;
    const char *second_title = "x11-probe-second";
    const char *second_class = "org.example.X11ProbeSecond";
    const char *second_instance = "x11-probe-second";
    int second_x = 640;
    int second_y = 360;
    int second_width = 220;
    int second_height = 150;

    for (int i = 1; i < argc; i++) {
        const char *arg = argv[i];
        if (strcmp(arg, "--decorated") == 0) {
            decorated = 1;
            initial_motif = 0;
        } else if (strcmp(arg, "--motif-decorated") == 0) {
            decorated = 1;
            initial_motif = 2;
        } else if (strcmp(arg, "--undecorated") == 0) {
            decorated = 0;
            initial_motif = 1;
        } else if (strcmp(arg, "--skip-taskbar") == 0) {
            skip_taskbar = 1;
        } else if (strcmp(arg, "--override-redirect") == 0) {
            override_redirect = 1;
        } else if (strcmp(arg, "--dialog") == 0) {
            dialog = 1;
        } else if (strcmp(arg, "--modal") == 0) {
            modal = 1;
        } else if (strcmp(arg, "--withdrawn") == 0) {
            withdrawn = 1;
        } else if (strcmp(arg, "--second-window") == 0) {
            second_window = 1;
        } else if (strcmp(arg, "--second-title") == 0 ||
            strcmp(arg, "--second-class") == 0 ||
            strcmp(arg, "--second-instance") == 0 ||
            strcmp(arg, "--second-geometry") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "x11-probe: %s needs a value\n", arg);
                usage(stderr);
                return 2;
            }
            const char *value = argv[++i];
            if (strcmp(arg, "--second-title") == 0) {
                if (!*value) {
                    fprintf(stderr,
                        "x11-probe: --second-title needs a value\n");
                    return 2;
                }
                second_title = value;
            } else if (strcmp(arg, "--second-class") == 0) {
                if (!*value) {
                    fprintf(stderr,
                        "x11-probe: --second-class needs a value\n");
                    return 2;
                }
                second_class = value;
            } else if (strcmp(arg, "--second-instance") == 0) {
                if (!*value) {
                    fprintf(stderr,
                        "x11-probe: --second-instance needs a value\n");
                    return 2;
                }
                second_instance = value;
            } else if (parse_geometry(value, &second_x, &second_y,
                &second_width, &second_height) != 0) {
                fprintf(stderr,
                    "x11-probe: invalid --second-geometry '%s'\n", value);
                return 2;
            }
            second_window = 1;
        } else if (strcmp(arg, "--title") == 0 ||
            strcmp(arg, "--class") == 0 ||
            strcmp(arg, "--instance") == 0 ||
            strcmp(arg, "--geometry") == 0 ||
            strcmp(arg, "--min-size") == 0 ||
            strcmp(arg, "--max-size") == 0 ||
            strcmp(arg, "--frame-extents") == 0 ||
            strcmp(arg, "--input-rect") == 0 ||
            strcmp(arg, "--bounding-rect") == 0 ||
            strcmp(arg, "--opaque-rect") == 0 ||
            strcmp(arg, "--transient-for") == 0 ||
            strcmp(arg, "--motif-raw") == 0 ||
            strcmp(arg, "--backup-raw") == 0 ||
            strcmp(arg, "--tag") == 0 ||
            strcmp(arg, "--retitle") == 0 ||
            strcmp(arg, "--reclass") == 0) {
            if (i + 1 >= argc) {
                fprintf(stderr, "x11-probe: %s needs a value\n", arg);
                usage(stderr);
                return 2;
            }
            const char *value = argv[++i];
            if (strcmp(arg, "--title") == 0) {
                title = value;
            } else if (strcmp(arg, "--class") == 0) {
                wm_class = value;
            } else if (strcmp(arg, "--instance") == 0) {
                instance = value;
            } else if (strcmp(arg, "--geometry") == 0) {
                if (parse_geometry(value, &x, &y, &width, &height) != 0) {
                    fprintf(stderr, "x11-probe: invalid --geometry '%s'\n",
                        value);
                    return 2;
                }
            } else if (strcmp(arg, "--min-size") == 0) {
                if (parse_size(value, &min_width, &min_height) != 0) {
                    fprintf(stderr, "x11-probe: invalid --min-size '%s'\n",
                        value);
                    return 2;
                }
            } else if (strcmp(arg, "--max-size") == 0) {
                if (parse_size(value, &max_width, &max_height) != 0) {
                    fprintf(stderr, "x11-probe: invalid --max-size '%s'\n",
                        value);
                    return 2;
                }
            } else if (strcmp(arg, "--bounding-rect") == 0) {
                if (bounding_rect_count >= MAX_INPUT_RECTS) {
                    fprintf(stderr,
                        "x11-probe: too many --bounding-rect options\n");
                    return 2;
                }
                int *rect = bounding_rects[bounding_rect_count];
                if (parse_extents(value, rect) != 0 ||
                    rect[2] <= 0 || rect[3] <= 0) {
                    fprintf(stderr, "x11-probe: invalid --bounding-rect '%s'\n",
                        value);
                    return 2;
                }
                bounding_rect_count++;
            } else if (strcmp(arg, "--opaque-rect") == 0) {
                if (opaque_rect_count >= MAX_INPUT_RECTS) {
                    fprintf(stderr,
                        "x11-probe: too many --opaque-rect options\n");
                    return 2;
                }
                int *rect = opaque_rects[opaque_rect_count];
                if (parse_extents(value, rect) != 0 ||
                    rect[2] <= 0 || rect[3] <= 0) {
                    fprintf(stderr, "x11-probe: invalid --opaque-rect '%s'\n",
                        value);
                    return 2;
                }
                opaque_rect_count++;
            } else if (strcmp(arg, "--input-rect") == 0) {
                if (input_rect_count >= MAX_INPUT_RECTS) {
                    fprintf(stderr,
                        "x11-probe: too many --input-rect options\n");
                    return 2;
                }
                int *rect = input_rects[input_rect_count];
                if (parse_extents(value, rect) != 0 ||
                    rect[2] <= 0 || rect[3] <= 0) {
                    fprintf(stderr, "x11-probe: invalid --input-rect '%s'\n",
                        value);
                    return 2;
                }
                input_rect_count++;
            } else if (strcmp(arg, "--transient-for") == 0) {
                char *end = NULL;
                unsigned long value_xid = strtoul(value, &end, 0);
                if (end == value || *end != '\0' || value_xid == 0) {
                    fprintf(stderr, "x11-probe: invalid --transient-for '%s'\n",
                        value);
                    return 2;
                }
                transient_for = (Window)value_xid;
            } else if (strcmp(arg, "--motif-raw") == 0) {
                int count = 0;
                if (parse_words(value, raw_motif, 5, &count) != 0 ||
                    count != 5) {
                    fprintf(stderr, "x11-probe: --motif-raw needs five "
                        "32-bit words: '%s'\n", value);
                    return 2;
                }
                has_raw_motif = 1;
            } else if (strcmp(arg, "--backup-raw") == 0) {
                int count = 0;
                if (parse_words(value, backup_words, 16, &count) != 0) {
                    fprintf(stderr, "x11-probe: invalid --backup-raw '%s'\n",
                        value);
                    return 2;
                }
                backup_count = count;
                has_backup_raw = 1;
            } else if (strcmp(arg, "--tag") == 0) {
                if (!*value) {
                    fprintf(stderr, "x11-probe: --tag needs a value\n");
                    return 2;
                }
                tag_value = value;
            } else if (strcmp(arg, "--retitle") == 0) {
                if (!*value) {
                    fprintf(stderr, "x11-probe: --retitle needs a value\n");
                    return 2;
                }
                retitle = value;
            } else if (strcmp(arg, "--reclass") == 0) {
                if (!*value) {
                    fprintf(stderr, "x11-probe: --reclass needs a value\n");
                    return 2;
                }
                reclass = value;
            } else if (parse_extents(value, frame_extents) != 0) {
                fprintf(stderr, "x11-probe: invalid --frame-extents '%s'\n",
                    value);
                return 2;
            }
            if (strcmp(arg, "--frame-extents") == 0)
                has_frame_extents = 1;
        } else if (strcmp(arg, "--argb") == 0) {
            argb = 1;
        } else if (strcmp(arg, "--help") == 0 || strcmp(arg, "-h") == 0) {
            usage(stdout);
            return 0;
        } else {
            fprintf(stderr, "x11-probe: unknown option '%s'\n", arg);
            usage(stderr);
            return 2;
        }
    }

    setvbuf(stdout, NULL, _IOLBF, 0);

    Display *dpy = XOpenDisplay(NULL);
    if (!dpy) {
        const char *name = getenv("DISPLAY");
        fprintf(stderr, "x11-probe: cannot open display %s\n",
            name ? name : "(unset)");
        return 1;
    }
    if (setup_signals() != 0) {
        fprintf(stderr, "x11-probe: cannot install signal handlers: %s\n",
            strerror(errno));
        XCloseDisplay(dpy);
        return 1;
    }

    int screen = DefaultScreen(dpy);
    Window root = RootWindow(dpy, screen);
    int depth = DefaultDepth(dpy, screen);
    Visual *visual = DefaultVisual(dpy, screen);
    Colormap colormap = DefaultColormap(dpy, screen);
    if (argb) {
        XVisualInfo visual_info;
        if (!XMatchVisualInfo(dpy, screen, 32, TrueColor, &visual_info)) {
            fprintf(stderr, "x11-probe: no 32-bit ARGB visual available\n");
            XCloseDisplay(dpy);
            return 1;
        }
        depth = 32;
        visual = visual_info.visual;
        colormap = XCreateColormap(dpy, root, visual, AllocNone);
    }
    XColor background;
    memset(&background, 0, sizeof(background));
    background.red = BACKGROUND_RED * 257;
    background.green = BACKGROUND_GREEN * 257;
    background.blue = BACKGROUND_BLUE * 257;
    if (!XAllocColor(dpy, colormap, &background)) {
        fprintf(stderr, "x11-probe: cannot allocate the background colour\n");
        XCloseDisplay(dpy);
        return 1;
    }

    XSetWindowAttributes attributes;
    memset(&attributes, 0, sizeof(attributes));
    attributes.background_pixel = background.pixel;
    attributes.border_pixel = 0;
    attributes.event_mask = ExposureMask | StructureNotifyMask;
    attributes.colormap = colormap;
    unsigned long attribute_mask =
        CWBackPixel | CWBorderPixel | CWEventMask | CWColormap;
    if (override_redirect) {
        attributes.override_redirect = True;
        attribute_mask |= CWOverrideRedirect;
    }
    Window win = XCreateWindow(dpy, root, x, y, (unsigned int)width,
        (unsigned int)height, 0, (unsigned int)depth, InputOutput,
        visual, attribute_mask, &attributes);
    if (!win) {
        fprintf(stderr, "x11-probe: cannot create the window\n");
        XCloseDisplay(dpy);
        return 1;
    }

    if (input_rect_count > 0) {
        XRectangle shape_rects[MAX_INPUT_RECTS];
        for (int i = 0; i < input_rect_count; i++) {
            shape_rects[i] = (XRectangle){
                .x = (short)input_rects[i][0],
                .y = (short)input_rects[i][1],
                .width = (unsigned short)input_rects[i][2],
                .height = (unsigned short)input_rects[i][3],
            };
        }
        XShapeCombineRectangles(dpy, win, ShapeInput, 0, 0, shape_rects,
            input_rect_count, ShapeSet, Unsorted);
    }

    if (bounding_rect_count > 0) {
        XRectangle shape_rects[MAX_INPUT_RECTS];
        for (int i = 0; i < bounding_rect_count; i++) {
            shape_rects[i] = (XRectangle){
                .x = (short)bounding_rects[i][0],
                .y = (short)bounding_rects[i][1],
                .width = (unsigned short)bounding_rects[i][2],
                .height = (unsigned short)bounding_rects[i][3],
            };
        }
        XShapeCombineRectangles(dpy, win, ShapeBounding, 0, 0, shape_rects,
            bounding_rect_count, ShapeSet, Unsorted);
    }

    Atom motif_hints = XInternAtom(dpy, "_MOTIF_WM_HINTS", False);
    Atom gtk_frame_extents = XInternAtom(dpy, "_GTK_FRAME_EXTENTS", False);
    Atom net_wm_name = XInternAtom(dpy, "_NET_WM_NAME", False);
    Atom net_wm_pid = XInternAtom(dpy, "_NET_WM_PID", False);
    Atom utf8_string = XInternAtom(dpy, "UTF8_STRING", False);
    Atom wm_delete_window = XInternAtom(dpy, "WM_DELETE_WINDOW", False);
    Atom tag_atom = XInternAtom(dpy, "_NET_WM_WINDOW_TAG", False);
    Atom backup_atom = XInternAtom(dpy, "_WINDOW_TWEAKS_ORIG_MOTIF", False);
    Atom input_shape_atom =
        XInternAtom(dpy, "_WINDOW_TWEAKS_INPUT_SHAPE", False);
    Atom net_wm_opaque_region =
        XInternAtom(dpy, "_NET_WM_OPAQUE_REGION", False);
    Atom bounding_shape_atom =
        XInternAtom(dpy, "_WINDOW_TWEAKS_BOUNDING_SHAPE", False);
    Atom opaque_backup_atom =
        XInternAtom(dpy, "_WINDOW_TWEAKS_OPAQUE_REGION", False);
    Atom net_wm_state = XInternAtom(dpy, "_NET_WM_STATE", False);
    Atom net_wm_state_modal = XInternAtom(dpy, "_NET_WM_STATE_MODAL", False);
    Atom net_wm_state_skip_taskbar =
        XInternAtom(dpy, "_NET_WM_STATE_SKIP_TASKBAR", False);
    Atom net_wm_window_type = XInternAtom(dpy, "_NET_WM_WINDOW_TYPE", False);
    Atom net_wm_window_type_dialog =
        XInternAtom(dpy, "_NET_WM_WINDOW_TYPE_DIALOG", False);
    Atom wm_transient_for = XInternAtom(dpy, "WM_TRANSIENT_FOR", False);

    if (opaque_rect_count > 0) {
        unsigned long words[MAX_INPUT_RECTS * 4];
        int count = 0;
        for (int i = 0; i < opaque_rect_count; i++) {
            words[count++] = (unsigned long)opaque_rects[i][0];
            words[count++] = (unsigned long)opaque_rects[i][1];
            words[count++] = (unsigned long)opaque_rects[i][2];
            words[count++] = (unsigned long)opaque_rects[i][3];
        }
        XChangeProperty(dpy, win, net_wm_opaque_region, XA_CARDINAL, 32,
            PropModeReplace, (const unsigned char *)words, count);
    }

    XStoreName(dpy, win, title);
    XChangeProperty(dpy, win, net_wm_name, utf8_string, 8, PropModeReplace,
        (const unsigned char *)title, (int)strlen(title));
    long pid = (long)getpid();
    XChangeProperty(dpy, win, net_wm_pid, XA_CARDINAL, 32, PropModeReplace,
        (const unsigned char *)&pid, 1);

    XClassHint class_hint;
    class_hint.res_name = (char *)instance;
    class_hint.res_class = (char *)wm_class;
    XSetClassHint(dpy, win, &class_hint);

    XSetWMProtocols(dpy, win, &wm_delete_window, 1);

    XSizeHints size_hints;
    memset(&size_hints, 0, sizeof(size_hints));
    size_hints.flags = PPosition | PSize | USPosition | USSize;
    size_hints.x = x;
    size_hints.y = y;
    size_hints.width = width;
    size_hints.height = height;
    if (min_width > 0) {
        size_hints.flags |= PMinSize;
        size_hints.min_width = min_width;
        size_hints.min_height = min_height;
    }
    if (max_width > 0) {
        size_hints.flags |= PMaxSize;
        size_hints.max_width = max_width;
        size_hints.max_height = max_height;
    }
    XSetWMNormalHints(dpy, win, &size_hints);

    if (has_frame_extents) {
        long extents[4] = {
            frame_extents[0],
            frame_extents[1],
            frame_extents[2],
            frame_extents[3],
        };
        XChangeProperty(dpy, win, gtk_frame_extents, XA_CARDINAL, 32,
            PropModeReplace, (const unsigned char *)extents, 4);
    }

    if (skip_taskbar || modal) {
        long states[2];
        int count = 0;
        if (skip_taskbar)
            states[count++] = (long)net_wm_state_skip_taskbar;
        if (modal)
            states[count++] = (long)net_wm_state_modal;
        XChangeProperty(dpy, win, net_wm_state, XA_ATOM, 32, PropModeReplace,
            (const unsigned char *)states, count);
    }
    if (dialog) {
        long type = (long)net_wm_window_type_dialog;
        XChangeProperty(dpy, win, net_wm_window_type, XA_ATOM, 32,
            PropModeReplace, (const unsigned char *)&type, 1);
    }
    if (transient_for) {
        long parent = (long)transient_for;
        XChangeProperty(dpy, win, wm_transient_for, XA_WINDOW, 32,
            PropModeReplace, (const unsigned char *)&parent, 1);
    }

    Window second_win = 0;
    if (second_window) {
        XSetWindowAttributes second_attributes;
        memset(&second_attributes, 0, sizeof(second_attributes));
        second_attributes.background_pixel = background.pixel;
        second_attributes.border_pixel = 0;
        second_attributes.event_mask = ExposureMask | StructureNotifyMask;
        unsigned long second_mask =
            CWBackPixel | CWBorderPixel | CWEventMask;
        second_win = XCreateWindow(dpy, root, second_x, second_y,
            (unsigned int)second_width, (unsigned int)second_height, 0,
            DefaultDepth(dpy, screen), InputOutput, DefaultVisual(dpy, screen),
            second_mask, &second_attributes);
        if (!second_win) {
            fprintf(stderr, "x11-probe: cannot create the second window\n");
            XDestroyWindow(dpy, win);
            XSync(dpy, False);
            XCloseDisplay(dpy);
            return 1;
        }
        XStoreName(dpy, second_win, second_title);
        XChangeProperty(dpy, second_win, net_wm_name, utf8_string, 8,
            PropModeReplace, (const unsigned char *)second_title,
            (int)strlen(second_title));
        XChangeProperty(dpy, second_win, net_wm_pid, XA_CARDINAL, 32,
            PropModeReplace, (const unsigned char *)&pid, 1);
        XClassHint second_class_hint = {
            .res_name = (char *)second_instance,
            .res_class = (char *)second_class,
        };
        XSetClassHint(dpy, second_win, &second_class_hint);
        XSetWMProtocols(dpy, second_win, &wm_delete_window, 1);
        XSizeHints second_size_hints;
        memset(&second_size_hints, 0, sizeof(second_size_hints));
        second_size_hints.flags =
            PPosition | PSize | USPosition | USSize;
        second_size_hints.x = second_x;
        second_size_hints.y = second_y;
        second_size_hints.width = second_width;
        second_size_hints.height = second_height;
        XSetWMNormalHints(dpy, second_win, &second_size_hints);
    }

    Probe probe = {
        .dpy = dpy,
        .win = win,
        .motif_hints = motif_hints,
        .tag = tag_atom,
        .backup = backup_atom,
        .input_shape = input_shape_atom,
        .net_wm_opaque_region = net_wm_opaque_region,
        .bounding_shape = bounding_shape_atom,
        .opaque_backup = opaque_backup_atom,
        .depth = depth,
        .wm_delete_window = wm_delete_window,
        .net_wm_state = net_wm_state,
        .net_wm_state_skip_taskbar = net_wm_state_skip_taskbar,
        .net_wm_name = net_wm_name,
        .utf8_string = utf8_string,
        .instance = instance,
        .retitle = retitle,
        .reclass = reclass,
        .decorated = decorated,
        .mapped = !withdrawn,
    };
    if (has_raw_motif)
        write_motif_words(&probe, raw_motif);
    else if (initial_motif == 2)
        write_original_motif_hints(&probe);
    else if (!decorated)
        write_motif_hints(&probe, 0);
    if (has_backup_raw)
        write_backup_words(&probe, backup_words, backup_count);
    if (tag_value)
        write_tag_property(&probe, tag_value);

    if (!withdrawn) {
        XMapWindow(dpy, win);
        if (second_win)
            XMapWindow(dpy, second_win);
    }
    XSync(dpy, False);
    printf("x11-probe ready xid=0x%lx\n", (unsigned long)win);
    if (second_win)
        printf("x11-probe second xid=0x%lx\n",
            (unsigned long)second_win);
    fflush(stdout);

    int running = 1;
    int xfd = ConnectionNumber(dpy);
    while (running) {
        while (running && XPending(dpy) > 0) {
            XEvent event;
            XNextEvent(dpy, &event);
            switch (event.type) {
            case Expose:
                if (event.xexpose.count == 0)
                    XClearWindow(dpy, event.xexpose.window);
                break;
            case ConfigureNotify:
                /* The X server repaints exposed areas from background_pixel;
                 * keep the event in the loop so moves/resizes stay handled. */
                break;
            case ClientMessage:
                if ((Atom)event.xclient.data.l[0] == wm_delete_window) {
                    printf("x11-probe closing\n");
                    fflush(stdout);
                    running = 0;
                }
                break;
            default:
                break;
            }
        }
        if (!running)
            break;
        XFlush(dpy);
        handle_signals(&probe, &running);
        if (!running)
            break;
        fd_set read_fds;
        FD_ZERO(&read_fds);
        FD_SET(xfd, &read_fds);
        FD_SET(signal_fds[0], &read_fds);
        int max_fd = xfd > signal_fds[0] ? xfd : signal_fds[0];
        if (select(max_fd + 1, &read_fds, NULL, NULL, NULL) < 0) {
            if (errno == EINTR)
                continue;
            perror("x11-probe: select");
            running = 0;
            break;
        }
        if (FD_ISSET(signal_fds[0], &read_fds))
            handle_signals(&probe, &running);
    }

    XDestroyWindow(dpy, win);
    if (second_win)
        XDestroyWindow(dpy, second_win);
    XSync(dpy, False);
    XCloseDisplay(dpy);
    close(signal_fds[0]);
    close(signal_fds[1]);
    return 0;
}
