// Shared lexical helpers for the CSS reader, selector parser and value grammar.
//
// These routines only understand quotes, escapes and bracket nesting. Keeping
// them in one place avoids each parser slowly developing a different idea of
// where a comma or semicolon at top level lives.

/** Return the index just past a quoted string starting at `index`. */
export function skipString(text, index) {
    const quote = text[index];
    index++;
    while (index < text.length) {
        const ch = text[index];
        index++;
        if (ch === '\\') {
            index++;
            continue;
        }
        if (ch === quote)
            return index;
    }
    return index;
}

/** Split on a separator outside quotes, parentheses and attribute brackets. */
export function splitTop(text, separator = ',') {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"' || ch === '\'') {
            i = skipString(text, i) - 1;
            continue;
        }
        if (ch === '(' || ch === '[')
            depth++;
        else if (ch === ')' || ch === ']')
            depth--;
        else if (ch === separator && depth === 0) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}
