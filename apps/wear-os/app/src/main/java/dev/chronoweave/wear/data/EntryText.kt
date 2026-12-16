package dev.chronoweave.wear.data

/** Rules shared with the server for dictated titles and notes. Excess is shown to the user, never trimmed away. */
object EntryText {
    const val MAX_TITLE_CHARS = 80
    const val MAX_NOTE_CHARS = 240

    fun maxChars(kind: DraftKind): Int = if (kind == DraftKind.TITLE) MAX_TITLE_CHARS else MAX_NOTE_CHARS

    /** One line, no control characters, single spaces (speech and keyboards may insert line breaks). */
    fun clean(raw: CharSequence): String {
        val out = StringBuilder(raw.length)
        var gap = false
        for (c in raw) {
            if (c.isWhitespace() || Character.isISOControl(c) || c == ' ' || c == ' ') {
                gap = out.isNotEmpty()
            } else {
                if (gap) out.append(' ')
                gap = false
                out.append(c)
            }
        }
        return out.toString()
    }

    /** Length as the server counts it: Unicode code points. */
    fun length(text: String): Int = text.codePointCount(0, text.length)

    fun isValid(kind: DraftKind, text: String): Boolean {
        val t = text.trim()
        return t.isNotEmpty() && t.none { Character.isISOControl(it) } && length(t) <= maxChars(kind)
    }
}
