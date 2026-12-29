/*
 * x11-pointer - X11 pointer helpers for the pure X11 cursor tests.
 *
 * Commands:
 *   x11-pointer warp X Y   warp the pointer to root coordinates X,Y
 *   x11-pointer cursor     print the current cursor image hash and hotspot
 *
 * Build with tests/build-x11-probe.sh.
 */
#define _POSIX_C_SOURCE 200809L

#include <X11/Xlib.h>
#include <X11/extensions/Xfixes.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint64_t cursor_hash(const XFixesCursorImage *image) {
    uint64_t hash = UINT64_C(1469598103934665603);
    const unsigned long *pixel = image->pixels;
    size_t count = (size_t)image->width * (size_t)image->height;
    for (size_t i = 0; i < count; i++) {
        uint64_t value = pixel[i];
        for (int byte = 0; byte < 8; byte++) {
            hash ^= (value >> (byte * 8)) & 0xffu;
            hash *= UINT64_C(1099511628211);
        }
    }
    hash ^= (uint64_t)(image->xhot & 0xffff);
    hash *= UINT64_C(1099511628211);
    hash ^= (uint64_t)(image->yhot & 0xffff);
    hash *= UINT64_C(1099511628211);
    return hash;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: %s warp X Y | cursor\n", argv[0]);
        return 2;
    }

    Display *display = XOpenDisplay(NULL);
    if (!display) {
        fprintf(stderr, "x11-pointer: cannot open display\n");
        return 1;
    }

    int status = 0;
    if (strcmp(argv[1], "warp") == 0 && argc == 4) {
        int x = atoi(argv[2]);
        int y = atoi(argv[3]);
        Window root = DefaultRootWindow(display);
        XWarpPointer(display, None, root, 0, 0, 0, 0, x, y);
        XSync(display, False);
    } else if (strcmp(argv[1], "cursor") == 0 && argc == 2) {
        XFixesCursorImage *image = XFixesGetCursorImage(display);
        if (!image) {
            fprintf(stderr, "x11-pointer: XFixesGetCursorImage failed\n");
            status = 1;
        } else {
            printf("w=%u h=%u xhot=%u yhot=%u hash=%016" PRIx64 "\n",
                image->width, image->height, image->xhot, image->yhot,
                cursor_hash(image));
            XFree(image);
        }
    } else {
        fprintf(stderr, "usage: %s warp X Y | cursor\n", argv[0]);
        status = 2;
    }

    XCloseDisplay(display);
    return status;
}
