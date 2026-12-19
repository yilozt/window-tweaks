/*
 * Three windows with different decoration expectations:
 *
 *   A: GtkWindow with the default titlebar  -> GTK should use SSD if the
 *      compositor advertises server-side decorations.
 *   B: GtkWindow with a custom GtkHeaderBar  -> GTK must keep CSD
 *      (client_decorated = TRUE).
 *   C: gtk_window_set_decorated(FALSE)       -> control case, no decoration at
 *      all; geometry has no shadow inset.
 *
 * The window quits itself after 12 seconds so it can be run unattended.
 *
 * Test env (all optional):
 *   SSD_DECORATION_TEST_SINGLE=1        only window A
 *   SSD_DECORATION_TEST_CSD_ONLY=1      only window B (probe-custom, CSD), so a
 *                                  second app can take focus with a CSD window
 *   SSD_DECORATION_TEST_SQUARE=1        CSD windows keep square corners and
 *                                  their client-drawn square shadow
 *   SSD_DECORATION_TEST_CORNER=1        put text at the content's bottom-right
 *                                  corner (shader clipping checks)
 *   SSD_DECORATION_TEST_PHOTO=1         draw a photo-like multi-colour top
 *                                  edge on window A (non-uniform sampling)
 *   SSD_DECORATION_TEST_SIDEBAR=1       draw a flat sidebar + divider +
 *                                  content top edge on window A
 *   SSD_DECORATION_TEST_SIDEBAR=rtl     the same layout mirrored (sidebar right)
 *   SSD_DECORATION_TEST_NAME=<title>    rename window A (sampling tests)
 *   SSD_DECORATION_TEST_MAXIMIZE=1      maximize window A after 300 ms
 *   SSD_DECORATION_TEST_RESTORE=1       unmaximize A after 3 s (with MAXIMIZE)
 *   SSD_DECORATION_TEST_RENAME=1        rename window A after 2 s
 *   SSD_DECORATION_TEST_CSD_CHILD=1     SSD main A + a transient CSD child
 *                                  (test per-window CSD inside an SSD app)
 *   SSD_DECORATION_TEST_SSD_CHILD=1     CSD main B + a transient SSD child A
 *                                  (test per-window SSD inside a CSD app; use
 *                                  with `ssd-frame --`, not `--auto`, because
 *                                  the CSD first toplevel would be relaunched)
 *   SSD_DECORATION_TEST_RECOLOR_FILE=<path>
 *                                  when <path> appears, change window A's
 *                                  background so the client emits damage
 */

#include <gtk/gtk.h>

static const char *css =
    "window { background: #20242c; }\n"
    "window.square { border-radius: 0px; }\n"
    "label.probe { color: #e8e8e8; font-size: 21px; font-weight: 600; }\n"
    "label.hint  { color: #9aa4b2; font-size: 14px; }\n"
    "label.corner { color: #ff5566; font-size: 16px; font-weight: 700; }\n"
    "window.a { background: #243447; }\n"
    "window.a.recolored { background: #e8b84a; }\n"
    /* A photo-like top: every scanline of the first rows has several colours,
     * so the 8 px sample is not a fixed colour. */
    "window.a.photo { background-image: linear-gradient(90deg, #c01c28,"
    " #f5c211, #26a269, #1c71d8, #9141ac); }\n"
    /* A flat sidebar (22 % wide) + 1 px divider + content top edge; the
     * mirrored gradient puts the sidebar on the right (RTL). */
    "window.a.sidebar { background-image: linear-gradient(90deg,"
    " #1d2329 0%, #1d2329 22%, #3c4650 22%, #3c4650 22.4%,"
    " #252d36 22.4%, #252d36 100%); }\n"
    "window.a.sidebar-rtl { background-image: linear-gradient(90deg,"
    " #252d36 0%, #252d36 77.6%, #3c4650 77.6%, #3c4650 78%,"
    " #1d2329 78%, #1d2329 100%); }\n"
    "window.b { background: #3a2b45; }\n"
    "window.c { background: #2b3a2b; }\n";

static gboolean quit_cb(gpointer data)
{
    g_application_quit(G_APPLICATION(data));
    return G_SOURCE_REMOVE;
}

static gboolean maximize_cb(gpointer data)
{
    gtk_window_maximize(GTK_WINDOW(data));
    gtk_window_present(GTK_WINDOW(data));
    return G_SOURCE_REMOVE;
}

static gboolean unmaximize_cb(gpointer data)
{
    gtk_window_unmaximize(GTK_WINDOW(data));
    return G_SOURCE_REMOVE;
}

/*
 * Test aid: rename window A while it is merged into the panel, so the smoke
 * test can check the live panel-content update and the title reported by a
 * later panel-title show.
 */
static gboolean show_dialog_cb(gpointer data)
{
    gtk_window_present(GTK_WINDOW(data));
    return G_SOURCE_REMOVE;
}

static gboolean open_menu_cb(gpointer data)
{
    GtkMenuButton *button = GTK_MENU_BUTTON(data);
    GtkPopover *popover = gtk_menu_button_get_popover(button);
    if (popover)
        gtk_popover_popup(popover);
    return G_SOURCE_REMOVE;
}

static gboolean rename_cb(gpointer data)
{
    gtk_window_set_title(GTK_WINDOW(data), "probe-default renamed");
    return G_SOURCE_REMOVE;
}

static GtkMenuButton *probe_menu_button;
static GtkWidget *probe_dialog;
static GtkWidget *probe_window_a;

/* A test aid for the damage-driven sample: when the file appears, change
 * window A's background so the client commits surface damage. */
static gboolean recolor_file_cb(gpointer data)
{
    const char *path = g_getenv("SSD_DECORATION_TEST_RECOLOR_FILE");
    if (!path || !probe_window_a)
        return G_SOURCE_REMOVE;
    if (!g_file_test(path, G_FILE_TEST_EXISTS))
        return G_SOURCE_CONTINUE;
    gtk_widget_add_css_class(probe_window_a, "recolored");
    return G_SOURCE_REMOVE;
}

static GtkWidget *make_body(const char *title, const char *hint)
{
    GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 6);
    gtk_widget_set_halign(box, GTK_ALIGN_CENTER);
    gtk_widget_set_valign(box, GTK_ALIGN_CENTER);

    GtkWidget *label = gtk_label_new(title);
    gtk_widget_add_css_class(label, "probe");
    gtk_box_append(GTK_BOX(box), label);

    GtkWidget *sub = gtk_label_new(hint);
    gtk_widget_add_css_class(sub, "hint");
    gtk_box_append(GTK_BOX(box), sub);

    /* Optional corner text: a CSD window with content at the very
     * bottom-right corner, for the shader's corner clipping checks. */
    if (g_getenv("SSD_DECORATION_TEST_CORNER")) {
        GtkWidget *overlay = gtk_overlay_new();
        gtk_overlay_set_child(GTK_OVERLAY(overlay), box);
        GtkWidget *corner = gtk_label_new("n fixed batch size");
        gtk_widget_add_css_class(corner, "corner");
        gtk_widget_set_halign(corner, GTK_ALIGN_END);
        gtk_widget_set_valign(corner, GTK_ALIGN_END);
        gtk_widget_set_margin_end(corner, 2);
        gtk_widget_set_margin_bottom(corner, 2);
        gtk_overlay_add_overlay(GTK_OVERLAY(overlay), corner);
        return overlay;
    }

    /* Optional xdg_popup test: a menu button with a small popover. */
    if (g_getenv("SSD_DECORATION_TEST_MENU") || g_getenv("SSD_DECORATION_TEST_MENU_OPEN")) {
        probe_menu_button = GTK_MENU_BUTTON(gtk_menu_button_new());
        gtk_menu_button_set_label(probe_menu_button, "Menu");
        GtkWidget *popover = gtk_popover_new();
        GtkWidget *menu_box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 4);
        gtk_widget_set_margin_start(menu_box, 8);
        gtk_widget_set_margin_end(menu_box, 8);
        gtk_widget_set_margin_top(menu_box, 8);
        gtk_widget_set_margin_bottom(menu_box, 8);
        GtkWidget *item = gtk_label_new("Popup item");
        gtk_widget_add_css_class(item, "hint");
        gtk_box_append(GTK_BOX(menu_box), item);
        gtk_popover_set_child(GTK_POPOVER(popover), menu_box);
        gtk_menu_button_set_popover(probe_menu_button, popover);
        gtk_box_append(GTK_BOX(box), GTK_WIDGET(probe_menu_button));
    }
    return box;
}

static GtkWidget *new_window(GtkApplication *app, const char *title, const char *css_class,
                             const char *body, const char *hint)
{
    GtkWidget *win = gtk_application_window_new(app);
    const char *name = g_getenv("SSD_DECORATION_TEST_NAME");
    if (name && g_strcmp0(title, "probe-default") == 0)
        title = name;
    gtk_window_set_title(GTK_WINDOW(win), title);
    gtk_window_set_default_size(GTK_WINDOW(win), 540, 340);
    gtk_widget_add_css_class(win, css_class);
    if (g_getenv("SSD_DECORATION_TEST_PHOTO") &&
        g_strcmp0(css_class, "a") == 0)
        gtk_widget_add_css_class(win, "photo");
    if (g_getenv("SSD_DECORATION_TEST_SIDEBAR") &&
        g_strcmp0(css_class, "a") == 0) {
        gtk_widget_add_css_class(win,
            g_strcmp0(g_getenv("SSD_DECORATION_TEST_SIDEBAR"), "rtl") == 0
                ? "sidebar-rtl" : "sidebar");
    }
    gtk_window_set_child(GTK_WINDOW(win), make_body(body, hint));
    return win;
}

static GtkWidget *new_csd_window(GtkApplication *app)
{
    GtkWidget *win = new_window(app, "probe-custom", "b",
                                "B · custom headerbar",
                                "GTK must keep CSD (request_mode CLIENT)");
    GtkWidget *header = gtk_header_bar_new();
    gtk_header_bar_set_title_widget(GTK_HEADER_BAR(header),
                                    gtk_label_new("custom headerbar"));
    gtk_window_set_titlebar(GTK_WINDOW(win), header);
    /* A square CSD window with a client-drawn shadow, like a toolkit that
     * does not round its own corners. */
    if (g_getenv("SSD_DECORATION_TEST_SQUARE"))
        gtk_widget_add_css_class(win, "square");
    return win;
}

static void on_activate(GtkApplication *app)
{
    /* Keep the process alive with no windows, like a tray or hidden app.
     * This lets the nested host test that it does not kill a client merely
     * because its last toplevel disappeared. */
    if (g_getenv("SSD_DECORATION_TEST_HOLD"))
        g_application_hold(G_APPLICATION(app));

    GtkCssProvider *provider = gtk_css_provider_new();
    gtk_css_provider_load_from_string(provider, css);
    gtk_style_context_add_provider_for_display(
        gdk_display_get_default(), GTK_STYLE_PROVIDER(provider),
        GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);

    if (g_getenv("SSD_DECORATION_TEST_CSD_CHILD")) {
        GtkWidget *a = new_window(app, "probe-default", "a",
                                  "A · default titlebar",
                                  "SSD main; child below is CSD");
        gtk_window_present(GTK_WINDOW(a));

        GtkWidget *child = new_csd_window(app);
        gtk_window_set_title(GTK_WINDOW(child), "probe-csd-child");
        gtk_window_set_transient_for(GTK_WINDOW(child), GTK_WINDOW(a));
        gtk_window_present(GTK_WINDOW(child));

        if (!g_getenv("SSD_DECORATION_TEST_STAY"))
            g_timeout_add_seconds(12, quit_cb, app);
        return;
    }

    if (g_getenv("SSD_DECORATION_TEST_SSD_CHILD")) {
        GtkWidget *b = new_csd_window(app);
        gtk_window_set_title(GTK_WINDOW(b), "probe-csd-main");

        GtkWidget *child = new_window(app, "probe-ssd-child", "a",
                                      "A · default titlebar child",
                                      "SSD child inside a CSD app");
        gtk_window_set_transient_for(GTK_WINDOW(child), GTK_WINDOW(b));

        /* Present the SSD child first so the compositor sees an SSD
         * declaration before the CSD main window. */
        gtk_window_present(GTK_WINDOW(child));
        gtk_window_present(GTK_WINDOW(b));

        if (!g_getenv("SSD_DECORATION_TEST_STAY"))
            g_timeout_add_seconds(12, quit_cb, app);
        return;
    }

    if (g_getenv("SSD_DECORATION_TEST_CSD_ONLY")) {
        GtkWidget *b = new_csd_window(app);
        gtk_window_present(GTK_WINDOW(b));
        if (!g_getenv("SSD_DECORATION_TEST_STAY"))
            g_timeout_add_seconds(12, quit_cb, app);
        return;
    }

    GtkWidget *a = new_window(app, "probe-default", "a",
                              "A · default titlebar",
                              "GTK should drop CSD and use SSD");
    probe_window_a = a;
    gtk_window_present(GTK_WINDOW(a));
    if (g_getenv("SSD_DECORATION_TEST_RECOLOR_FILE"))
        g_timeout_add(50, recolor_file_cb, NULL);

    if (!g_getenv("SSD_DECORATION_TEST_SINGLE")) {
        GtkWidget *b = new_csd_window(app);
        gtk_window_present(GTK_WINDOW(b));

        GtkWidget *c = new_window(app, "probe-undecorated", "c",
                                  "C · decorated = FALSE",
                                  "control: no CSD, no decoration request");
        gtk_window_set_decorated(GTK_WINDOW(c), FALSE);
        gtk_window_present(GTK_WINDOW(c));
    }

    if (g_getenv("SSD_DECORATION_TEST_DIALOG")) {
        probe_dialog = new_window(app, "probe-dialog", "b",
                                  "Dialog · transient",
                                  "modal child of probe-default");
        gtk_window_set_transient_for(GTK_WINDOW(probe_dialog), GTK_WINDOW(a));
        gtk_window_set_modal(GTK_WINDOW(probe_dialog), TRUE);
        g_timeout_add(500, show_dialog_cb, probe_dialog);
    }

    if (g_getenv("SSD_DECORATION_TEST_MAXIMIZE")) {
        g_timeout_add(300, maximize_cb, a);
        if (g_getenv("SSD_DECORATION_TEST_RESTORE"))
            g_timeout_add(3000, unmaximize_cb, a);
    }

    if (g_getenv("SSD_DECORATION_TEST_RENAME"))
        g_timeout_add(2000, rename_cb, a);

    if (g_getenv("SSD_DECORATION_TEST_MENU_OPEN") && probe_menu_button)
        g_timeout_add(800, open_menu_cb, probe_menu_button);

    if (!g_getenv("SSD_DECORATION_TEST_STAY"))
        g_timeout_add_seconds(12, quit_cb, app);
}

int main(int argc, char **argv)
{
    GtkApplication *app = gtk_application_new("org.example.SsdProbeTest",
                                              G_APPLICATION_DEFAULT_FLAGS |
                                              G_APPLICATION_NON_UNIQUE);
    g_signal_connect(app, "activate", G_CALLBACK(on_activate), NULL);
    int status = g_application_run(G_APPLICATION(app), argc, argv);
    g_object_unref(app);
    return status;
}
