#!/usr/bin/env python3
"""Parse test-hook D-Bus replies and query the decoded shell state.

The test hook returns states as a GVariant string tuple containing JSON
(GetInfo) or a plain string (GetEnv). Keeping the parsing and query logic in
one helper avoids building Python source from shell-quoted expressions on
every call. Queries are passed as argv and evaluated against the decoded JSON
document `d`.
"""

import ast
import json
import sys


def decode_tuple(raw):
    value = ast.literal_eval(raw.strip())
    if isinstance(value, tuple) and len(value) == 1:
        return value[0]
    return value


def load_info(raw):
    payload = decode_tuple(raw)
    return json.loads(payload)


def main(argv):
    if len(argv) < 2:
        print('usage: hook-query.py info|getenv|field ARGS...',
              file=sys.stderr)
        return 2
    mode = argv[1]
    raw = sys.stdin.read()
    if mode == 'info':
        print(decode_tuple(raw))
        return 0
    if mode == 'getenv':
        print(decode_tuple(raw))
        return 0
    if mode == 'field':
        if len(argv) < 3:
            print('hook-query.py field needs an expression', file=sys.stderr)
            return 2
        data = load_info(raw)
        # The expression is test-owned code passed as one argv item; it is not
        # interpolated into the Python program text. Keep the same names the
        # historical helper exposed to queries (len, all, next, ...).
        # Pass one namespace: generator expressions inside the query need to
        # resolve `d` from the same scope, not a separate locals mapping.
        namespace = {'__builtins__': __builtins__, 'd': data}
        value = eval(argv[2], namespace)
        print(value)
        return 0
    print(f'unknown hook-query.py mode: {mode}', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
