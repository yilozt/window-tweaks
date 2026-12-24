#!/bin/bash
# Static dependency-boundary checks for the extension layers.
#
# Verifies that:
#   - the compat barrel (lib/compat/index.js) stays deleted and unreferenced;
#   - Shell version/capability symbols only appear inside lib/compat/;
#   - the preferences import chain never reaches runtime.js, Shell config or
#     Shell GI modules (Clutter/Meta/St/Shell);
#   - pure-logic test import chains never reach runtime.js, Shell config or GI;
#   - every compat module annotates whether it depends on runtime.js;
#   - core logic and pure style grammar modules stay free of GI imports;
#   - Frame collaborators use its public facade instead of private fields;
#   - features use TrackerContext queries/services, not raw maps or slots;
#   - the shared decoration surface stays below frame and feature layers so
#     it cannot introduce an import cycle;
#   - view helpers expose stable accessors instead of leaking private fields;
#   - compat modules stay below business layers and never import behavior/;
#   - frame/ support modules never import frame.js, tracker or features.
#
# Usage: tests/check-boundaries.sh
# Exit status: 0 all checks pass, 1 one or more checks failed, 2 bad usage.

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)

if ! command -v python3 >/dev/null 2>&1; then
    echo "!! python3 is required for boundary checks" >&2
    exit 2
fi

python3 - "$ROOT" <<'PY'
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
failures = []


def fail(message):
    failures.append(message)


def rel(path):
    return str(path.relative_to(root))


def read(path):
    return path.read_text(encoding='utf-8')


# 1. The compat barrel is gone and nothing imports it.
barrel = root / 'extension/lib/compat/index.js'
if barrel.exists():
    fail('compat barrel still exists: extension/lib/compat/index.js')

import_re = re.compile(
    r'''(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]''',
    re.MULTILINE)


def resolve_local(path, spec):
    target = (path.parent / spec).resolve()
    if target.suffix not in ('.js', '.gjs'):
        for ext in ('.js', '.gjs'):
            candidate = target.with_suffix(ext)
            if candidate.exists():
                return candidate
        if (target / 'index.js').exists():
            return target / 'index.js'
    return target


def local_imports(path):
    text = read(path)
    return [resolve_local(path, spec) for spec in import_re.findall(text)
            if spec.startswith('.')]


def closure(entry):
    seen = set()
    pending = [entry.resolve()]
    external = set()
    while pending:
        path = pending.pop()
        if path in seen:
            continue
        seen.add(path)
        if not path.exists():
            continue
        for line in read(path).splitlines():
            match = re.search(r'''^(?:import\s+.*from\s+|export\s+.*from\s+|import\s*)['"]([^'"]+)['"]''', line)
            if match and not match.group(1).startswith('.'):
                external.add(match.group(1))
        pending.extend(local_imports(path))
    return seen, external


def check_no_imports(path):
    text = read(path)
    for spec in import_re.findall(text):
        if spec.endswith('compat/index.js'):
            fail(f'{rel(path)} imports the removed compat barrel')


for path in list((root / 'extension').rglob('*.js')) + list((root / 'tests').rglob('*.gjs')):
    check_no_imports(path)

# Every local import in the extension must resolve to a real file.
for path in sorted((root / 'extension').rglob('*.js')):
    for target in local_imports(path):
        if not target.exists():
            fail(f'{rel(path)} imports missing local module {target}')

# 2. Compat imports stay inside compat/ (pure helpers and thin adapters only).
compat_dir = (root / 'extension/lib/compat').resolve()
for path in sorted(compat_dir.glob('*.js')):
    for target in local_imports(path):
        if compat_dir not in target.resolve().parents:
            fail(f'{rel(path)} compat module imports upper layer {rel(target)}')

# 3. Version/capability symbols stay inside lib/compat/.
version_symbol_re = re.compile(r'\b(?:CAPS|SHELL_VERSION|PACKAGE_VERSION)\b')
business = [root / 'extension/extension.js', root / 'extension/prefs.js']
business += [p for p in (root / 'extension/lib').rglob('*.js')
             if 'compat' not in p.relative_to(root / 'extension/lib').parts[:1]]
for path in business:
    if not path.exists():
        continue
    for lineno, line in enumerate(read(path).splitlines(), 1):
        if version_symbol_re.search(line):
            fail(f'{rel(path)}:{lineno} references a compat version/capability symbol')

# 3. Preferences closure stays away from Shell runtime and Shell GI modules.
prefs_forbidden = (
    'compat/runtime.js',
    'resource:///org/gnome/shell/misc/config.js',
    'gi://Clutter',
    'gi://Meta',
    'gi://St',
    'gi://Shell',
)
prefs_files, prefs_external = closure(root / 'extension/prefs.js')
for path in sorted(prefs_files):
    text = read(path) if path.exists() else ''
    for lineno, line in enumerate(text.splitlines(), 1):
        if any(token in line for token in prefs_forbidden):
            fail(f'prefs import chain touches forbidden module at {rel(path)}:{lineno}')
for spec in sorted(prefs_external):
    if any(token in spec for token in prefs_forbidden):
        fail(f'prefs import chain imports forbidden module {spec}')

# 4. Pure logic tests do not touch GI, Shell config or compat/runtime.js.
pure_tests = [
    root / 'tests/test-compat.gjs',
    root / 'tests/test-contracts.gjs',
    root / 'tests/test-geometry.gjs',
    root / 'tests/test-modes.gjs',
    root / 'tests/test-state-key.gjs',
]
pure_forbidden = (
    'compat/runtime.js',
    'resource:///org/gnome/shell/misc/config.js',
    'gi://',
)
for entry in pure_tests:
    files, external = closure(entry)
    for path in sorted(files):
        text = read(path) if path.exists() else ''
        for lineno, line in enumerate(text.splitlines(), 1):
            if any(token in line for token in pure_forbidden):
                fail(f'pure test closure touches forbidden module at {rel(path)}:{lineno}')
    for spec in sorted(external):
        if any(token in spec for token in pure_forbidden):
            fail(f'{rel(entry)} imports forbidden module {spec}')

# 5. Core logic and pure style grammar modules stay GI-free.
core_dir = (root / 'extension/lib/core').resolve()
for entry in sorted(core_dir.glob('*.js')):
    files, external = closure(entry)
    for spec in sorted(external):
        if spec.startswith('gi://'):
            fail(f'{rel(entry)} core closure imports {spec}')
    for path in sorted(files):
        if path.suffix == '.js' and core_dir not in path.resolve().parents:
            fail(f'{rel(entry)} core closure reaches {rel(path)}')

pure_style = (
    'style/adwaitaSyntax.js',
    'style/styleValues.js',
    'style/cssSyntax.js',
    'style/cssSelector.js',
    'style/chromeStyle.js',
)
for name in pure_style:
    entry = root / 'extension/lib' / name
    files, external = closure(entry)
    for spec in sorted(external):
        if spec.startswith('gi://'):
            fail(f'{rel(entry)} pure style closure imports {spec}')
    for path in sorted(files):
        text = read(path) if path.exists() else ''
        if any(line.strip().startswith('import ') and 'gi://' in line
               for line in text.splitlines()):
            fail(f'{rel(entry)} pure style closure reaches {rel(path)}')

# 6. Frame collaborators use the public host facade, never private fields.
frame_private_re = re.compile(r'\b_?frame\._[A-Za-z]')
for path in sorted((root / 'extension').rglob('*.js')):
    if path.resolve() == (root / 'extension/lib/frame.js').resolve():
        continue
    for lineno, line in enumerate(read(path).splitlines(), 1):
        if frame_private_re.search(line):
            fail(f'{rel(path)}:{lineno} accesses Frame private state')

# 7. Every compat module states whether it depends on runtime.js.
for path in sorted((root / 'extension/lib/compat').glob('*.js')):
    if 'Runtime:' not in read(path):
        fail(f'{rel(path)} does not annotate its runtime.js dependency')

# 8. Features use context queries and declared services, not raw maps or
#    ad hoc cross-feature service slots.
legacy_context_re = re.compile(
    r'\b(?:ctx|context|_context)\.'
    r'(?:frames|csdFrames|watched|pendingDisable|windowMenu|csdRounder|'
    r'systemStyle|userStyle|accent)\b')
for path in sorted((root / 'extension/lib').rglob('*.js')):
    for lineno, line in enumerate(read(path).splitlines(), 1):
        stripped = line.strip()
        if stripped.startswith('//') or stripped.startswith('*'):
            continue
        if legacy_context_re.search(line):
            fail(f'{rel(path)}:{lineno} bypasses TrackerContext queries/services')

# 9. Frame support modules stay below Frame and features so they cannot
#    introduce import cycles or a second orchestration layer.
frame_dir = (root / 'extension/lib/frame').resolve()
frame_upper = (
    (root / 'extension/lib/frame.js').resolve(),
    (root / 'extension/lib/tracker.js').resolve(),
)
for path in sorted(frame_dir.glob('*.js')):
    for target in local_imports(path):
        resolved = target.resolve()
        if resolved in frame_upper or \
                (root / 'extension/lib/features') in resolved.parents:
            fail(f'{rel(path)} frame helper imports upper layer {rel(target)}')

# 10. The shared decoration surface is a chrome-layer module: it must not
#     import the frame or feature layers that consume it.
surface = root / 'extension/lib/chrome/decorationSurface.js'
if surface.exists():
    forbidden = (
        root / 'extension/lib/frame.js',
        root / 'extension/lib/tracker.js',
    )
    for target in local_imports(surface):
        if target in forbidden or \
                (root / 'extension/lib/features') in target.parents:
            fail(f'{rel(surface)} imports upper layer {rel(target)}')

# 11. View/widget internals stay behind public accessors.
view_private_re = re.compile(
    r'\b(?:view|button|child|icon)\._'
    r'(?:destroyed|control|decorationSide|hover|active|backdrop|maximized)\b')
for path in sorted((root / 'extension/lib').rglob('*.js')):
    if path.resolve() == (root / 'extension/lib/view/windowControl.js').resolve():
        continue
    for lineno, line in enumerate(read(path).splitlines(), 1):
        if view_private_re.search(line):
            fail(f'{rel(path)}:{lineno} accesses view/widget private state')

if failures:
    for message in failures:
        print(f'FAIL {message}')
    sys.exit(1)
print('ok   compatibility layer boundaries')
PY
