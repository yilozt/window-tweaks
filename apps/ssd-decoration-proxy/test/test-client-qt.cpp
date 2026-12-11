/*
 * Two Qt windows:
 *   - qt-default: a normal QMainWindow. Qt's Wayland backend uses the
 *     xdg-decoration protocol; if the compositor offers server-side
 *     decorations, Qt should drop its own (bradient) decoration.
 *   - qt-frameless: FramelessWindowHint, the control case.
 *
 * Quits after 12 seconds.
 */

#include <QApplication>
#include <QLabel>
#include <QMainWindow>
#include <QTimer>

static QMainWindow *make_window(const QString &title, bool frameless,
                                const QString &color)
{
    auto *window = new QMainWindow;
    window->setWindowTitle(title);
    window->resize(520, 340);
    if (frameless)
        window->setWindowFlag(Qt::FramelessWindowHint, true);

    auto *label = new QLabel(title + "\n" +
                             (frameless ? "frameless control" : "default Qt window"));
    label->setAlignment(Qt::AlignCenter);
    label->setStyleSheet(
        QStringLiteral("background:%1;color:#e8e8e8;font-size:21px;").arg(color));
    window->setCentralWidget(label);
    return window;
}

int main(int argc, char **argv)
{
    QApplication app(argc, argv);

    auto *normal = make_window(QStringLiteral("qt-default"), false,
                               QStringLiteral("#243447"));
    normal->show();

    auto *frameless = make_window(QStringLiteral("qt-frameless"), true,
                                  QStringLiteral("#2b3a2b"));
    frameless->show();

    QTimer::singleShot(12000, &app, &QApplication::quit);
    return app.exec();
}
