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
 *   --undecorated              start with _MOTIF_WM_HINTS decorations=0
 *   --frame-extents L,R,T,B    write _GTK_FRAME_EXTENTS for a CSD-style client
 *
 * Signals:
 *   SIGUSR1  toggle _MOTIF_WM_HINTS decorated/undecorated and log the state
 *   SIGTERM / SIGINT  exit cleanly
 *
 * Stdout events:
 *   x11-probe ready xid=0x...
 *   x11-probe hints=decorated|undecorated decorations=0|1
 *   x11-probe closing          (after WM_DELETE_WINDOW)
 *
 * Build with tests/build-x11-probe.sh.
 */
#define _POSIX_C_SOURCE 200809L

#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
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
#define MWM_HINTS_DECORATIONS (1UL << 1)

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
    Atom wm_delete_window;
    int decorated;
} Probe;

static void usage(FILE *stream) {
    fprintf(stream,
        "usage: x11-probe [--title TITLE] [--class CLASS] [--instance INSTANCE]\n"
        "                  [--geometry WxH+X+Y] [--min-size WxH] [--max-size WxH]\n"
        "                  [--decorated|--undecorated] [--frame-extents L,R,T,B]\n");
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

static void write_motif_hints(Probe *probe, int decorated) {
    unsigned long hints[5] = {
        MWM_HINTS_DECORATIONS,
        0,
        decorated ? 1UL : 0UL,
        0,
        0,
    };
    XChangeProperty(probe->dpy, probe->win, probe->motif_hints,
        probe->motif_hints, 32, PropModeReplace,
        (const unsigned char *)hints, 5);
    XFlush(probe->dpy);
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
    int decorated = 1;

    for (int i = 1; i < argc; i++) {
        const char *arg = argv[i];
        if (strcmp(arg, "--decorated") == 0) {
            decorated = 1;
        } else if (strcmp(arg, "--undecorated") == 0) {
            decorated = 0;
        } else if (strcmp(arg, "--title") == 0 ||
            strcmp(arg, "--class") == 0 ||
            strcmp(arg, "--instance") == 0 ||
            strcmp(arg, "--geometry") == 0 ||
            strcmp(arg, "--min-size") == 0 ||
            strcmp(arg, "--max-size") == 0 ||
            strcmp(arg, "--frame-extents") == 0) {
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
            } else if (parse_extents(value, frame_extents) != 0) {
                fprintf(stderr, "x11-probe: invalid --frame-extents '%s'\n",
                    value);
                return 2;
            }
            if (strcmp(arg, "--frame-extents") == 0)
                has_frame_extents = 1;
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
    XColor background;
    memset(&background, 0, sizeof(background));
    background.red = BACKGROUND_RED * 257;
    background.green = BACKGROUND_GREEN * 257;
    background.blue = BACKGROUND_BLUE * 257;
    if (!XAllocColor(dpy, DefaultColormap(dpy, screen), &background)) {
        fprintf(stderr, "x11-probe: cannot allocate the background colour\n");
        XCloseDisplay(dpy);
        return 1;
    }

    XSetWindowAttributes attributes;
    memset(&attributes, 0, sizeof(attributes));
    attributes.background_pixel = background.pixel;
    attributes.border_pixel = 0;
    attributes.event_mask = ExposureMask | StructureNotifyMask;
    Window win = XCreateWindow(dpy, root, x, y, (unsigned int)width,
        (unsigned int)height, 0, DefaultDepth(dpy, screen), InputOutput,
        DefaultVisual(dpy, screen),
        CWBackPixel | CWBorderPixel | CWEventMask, &attributes);
    if (!win) {
        fprintf(stderr, "x11-probe: cannot create the window\n");
        XCloseDisplay(dpy);
        return 1;
    }

    Atom motif_hints = XInternAtom(dpy, "_MOTIF_WM_HINTS", False);
    Atom gtk_frame_extents = XInternAtom(dpy, "_GTK_FRAME_EXTENTS", False);
    Atom net_wm_name = XInternAtom(dpy, "_NET_WM_NAME", False);
    Atom net_wm_pid = XInternAtom(dpy, "_NET_WM_PID", False);
    Atom utf8_string = XInternAtom(dpy, "UTF8_STRING", False);
    Atom wm_delete_window = XInternAtom(dpy, "WM_DELETE_WINDOW", False);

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

    Probe probe = {
        .dpy = dpy,
        .win = win,
        .motif_hints = motif_hints,
        .wm_delete_window = wm_delete_window,
        .decorated = decorated,
    };
    if (!decorated)
        write_motif_hints(&probe, 0);

    XMapWindow(dpy, win);
    XSync(dpy, False);
    printf("x11-probe ready xid=0x%lx\n", (unsigned long)win);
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
                    XClearWindow(dpy, win);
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
    XSync(dpy, False);
    XCloseDisplay(dpy);
    close(signal_fds[0]);
    close(signal_fds[1]);
    return 0;
}
