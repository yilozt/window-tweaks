// A small CSS syntax reader for GTK's CSS dialect.
//
// It parses the structure a stylesheet is made of: comments, strings, at-rules
// (`@media`, `@supports`, `@define-color`, `@import`), qualified rules, and
// declarations. Values stay as raw strings here; the cascade and value reader
// in userStyle.js interpret them.
//
// This is deliberately a syntax reader, not a browser CSS implementation: it
// keeps the source order and the nested at-rule conditions so the decoration
// cascade can decide what applies, instead of scanning with regular
// expressions.

function isWhitespace(ch) {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' ||
        ch === '\f';
}

function isIdentifierStart(ch) {
    return /[A-Za-z_-]/.test(ch);
}

function isIdentifierPart(ch) {
    return /[A-Za-z0-9_-]/.test(ch);
}

/**
 * Remove comments and skip strings while scanning. The reader returns the
 * index of the first character after a string or a comment, so braces and
 * semicolons inside either do not end a rule.
 */
class Reader {
    constructor(text) {
        this.text = text;
        this.index = 0;
        this.length = text.length;
    }

    eof() {
        return this.index >= this.length;
    }

    peek(offset = 0) {
        return this.text[this.index + offset] ?? '';
    }

    skipWhitespace() {
        while (!this.eof() && isWhitespace(this.peek()))
            this.index++;
    }

    skipString() {
        const quote = this.peek();
        this.index++;
        while (!this.eof()) {
            const ch = this.peek();
            this.index++;
            if (ch === '\\') {
                this.index++;
                continue;
            }
            if (ch === quote)
                return;
        }
    }

    skipComment() {
        this.index += 2;
        const end = this.text.indexOf('*/', this.index);
        this.index = end < 0 ? this.length : end + 2;
    }

    skipWhitespaceAndComments() {
        while (!this.eof()) {
            this.skipWhitespace();
            if (this.peek() === '/' && this.peek(1) === '*')
                this.skipComment();
            else
                break;
        }
    }

    /**
     * Read until one of `stops` at the current nesting depth. Strings,
     * comments, parentheses and brackets are skipped. Returns the raw text
     * with the stop character in `stop` (or '' at EOF) and leaves the reader
     * at the stop.
     */
    readUntil(stops) {
        const set = new Set(stops);
        let out = '';
        let depth = 0;
        while (!this.eof()) {
            const ch = this.peek();
            if (ch === '"' || ch === '\'') {
                const start = this.index;
                this.skipString();
                out += this.text.slice(start, this.index);
                continue;
            }
            if (ch === '/' && this.peek(1) === '*') {
                this.skipComment();
                out += ' ';
                continue;
            }
            if (ch === '(' || ch === '[') {
                depth++;
                out += ch;
                this.index++;
                continue;
            }
            if (ch === ')' || ch === ']') {
                depth--;
                out += ch;
                this.index++;
                continue;
            }
            if (depth === 0 && set.has(ch))
                return {text: out, stop: ch};
            out += ch;
            this.index++;
        }
        return {text: out, stop: ''};
    }

    readBlock() {
        // The reader is on '{'. Blocks nest: a media or supports block holds
        // rules, and `@keyframes` holds frames. Stopping at the first closing
        // brace would hand the rest of the file a stray `}` and lose every
        // rule boundary after it, so count the braces instead.
        this.index++;
        let depth = 1;
        let out = '';
        while (!this.eof()) {
            const ch = this.peek();
            if (ch === '"' || ch === '\'') {
                const start = this.index;
                this.skipString();
                out += this.text.slice(start, this.index);
                continue;
            }
            if (ch === '/' && this.peek(1) === '*') {
                this.skipComment();
                out += ' ';
                continue;
            }
            this.index++;
            if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                if (--depth === 0)
                    break;
            }
            out += ch;
        }
        return out;
    }
}

function splitDeclarations(text) {
    const reader = new Reader(text);
    const declarations = [];
    while (!reader.eof()) {
        reader.skipWhitespaceAndComments();
        if (reader.eof())
            break;
        const {text: declaration, stop} = reader.readUntil([';']);
        if (stop === ';')
            reader.index++;
        const colon = declaration.indexOf(':');
        if (colon > 0) {
            const name = declaration.slice(0, colon).trim();
            let value = declaration.slice(colon + 1).trim();
            let important = false;
            const priority = value.match(/\s*!important\s*$/i);
            if (priority) {
                important = true;
                value = value.slice(0, priority.index).trim();
            }
            if (name && value)
                declarations.push({name, value, important});
        }
    }
    return declarations;
}

function parseImport(prelude) {
    const match = prelude.match(/^\s*(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)|"([^"]*)"|'([^']*)')\s*([\s\S]*)$/i);
    if (!match)
        return null;
    return {
        url: match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '',
        media: (match[6] ?? '').trim(),
    };
}

function parseDefine(prelude) {
    const match = prelude.match(/^\s*([\w-]+)\s+([\s\S]+)$/);
    return match ? {name: match[1], value: match[2].trim()} : null;
}

/**
 * @param {string} text
 * @returns {{rules: Array, defines: Array, imports: Array}}
 *   A rule is `{selector, declarations, media, supports, order}`. `media` and
 *   `supports` are arrays carrying the enclosing at-rule preludes, so the
 *   cascade can evaluate them without flattening the source.
 */
export function parseStylesheet(text) {
    const reader = new Reader(String(text ?? ''));
    const rules = [];
    const defines = [];
    const imports = [];
    let order = 0;

    const parseNested = (block, media, supports) => {
        // A reader over the nested block; the outer reader stays untouched.
        const nestedReader = new Reader(block);
        const inner = [];
        while (!nestedReader.eof()) {
            nestedReader.skipWhitespaceAndComments();
            if (nestedReader.eof())
                break;
            if (nestedReader.peek() === '@') {
                nestedReader.index++;
                let name = '';
                while (!nestedReader.eof() &&
                    isIdentifierPart(nestedReader.peek())) {
                    name += nestedReader.peek();
                    nestedReader.index++;
                }
                const lower = name.toLowerCase();
                const prelude = nestedReader.readUntil(['{', ';']);
                if (prelude.stop === ';') {
                    nestedReader.index++;
                    if (lower === 'define-color') {
                        const define = parseDefine(prelude.text);
                        if (define)
                            defines.push({...define, media, supports,
                                order: order++});
                    } else if (lower === 'import') {
                        const imported = parseImport(prelude.text);
                        if (imported)
                            imports.push({...imported, order: order++});
                    }
                    continue;
                }
                const body = nestedReader.readBlock();
                if (lower === 'media') {
                    inner.push(...parseNested(body,
                        [...media, prelude.text.trim()], supports));
                } else if (lower === 'supports') {
                    inner.push(...parseNested(body, media,
                        [...supports, prelude.text.trim()]));
                } else if (lower === 'layer') {
                    inner.push(...parseNested(body, media, supports));
                }
                continue;
            }
            const prelude = nestedReader.readUntil(['{']);
            if (prelude.stop !== '{')
                break;
            const body = nestedReader.readBlock();
            const selector = prelude.text.trim();
            if (selector) {
                inner.push({
                    selector,
                    declarations: splitDeclarations(body),
                    media,
                    supports,
                    order: order++,
                });
            }
        }
        return inner;
    };

    // Parse the top level directly; nested blocks use parseNested.
    const top = [];
    while (!reader.eof()) {
        reader.skipWhitespaceAndComments();
        if (reader.eof())
            break;
        if (reader.peek() === '@') {
            reader.index++;
            let name = '';
            while (!reader.eof() && isIdentifierPart(reader.peek())) {
                name += reader.peek();
                reader.index++;
            }
            const lower = name.toLowerCase();
            const prelude = reader.readUntil(['{', ';']);
            if (prelude.stop === ';') {
                reader.index++;
                if (lower === 'import') {
                    const imported = parseImport(prelude.text);
                    if (imported)
                        imports.push({...imported, order: order++});
                } else if (lower === 'define-color') {
                    const define = parseDefine(prelude.text);
                    if (define)
                        defines.push({...define, media: [], supports: [],
                            order: order++});
                }
                continue;
            }
            const block = reader.readBlock();
            if (lower === 'media') {
                top.push(...parseNested(block,
                    [prelude.text.trim()], []));
            } else if (lower === 'supports') {
                top.push(...parseNested(block, [], [prelude.text.trim()]));
            } else if (lower === 'layer') {
                top.push(...parseNested(block, [], []));
            }
            continue;
        }
        const prelude = reader.readUntil(['{']);
        if (prelude.stop !== '{')
            break;
        const block = reader.readBlock();
        const selector = prelude.text.trim();
        if (selector) {
            top.push({
                selector,
                declarations: splitDeclarations(block),
                media: [],
                supports: [],
                order: order++,
            });
        }
    }
    rules.push(...top);
    return {rules, defines, imports};
}
