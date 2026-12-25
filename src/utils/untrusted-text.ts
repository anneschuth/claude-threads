/**
 * Preparing text that somebody else wrote before it goes to Claude.
 *
 * Claude Code expands `@path` in a user message: it reads the file and attaches
 * its contents, without a permission prompt and without regard to the working
 * directory (verified on CLI 2.0.74 and 2.1.358, also over stream-json). For
 * the person driving the session that is a feature. For text written by anyone
 * else it is a way to read files on the bot's machine.
 */

/** Zero-width space. The CLI only expands an `@` at the start or after whitespace. */
const ZERO_WIDTH_SPACE = '\u200B';

/**
 * Stop the CLI from expanding `@path` in `text`.
 *
 * The separator goes BEFORE the `@`, so the mention itself stays intact: when
 * Claude copies `@alice` into a reply it still notifies alice.
 */
export function neutralizeFileMentions(text: string): string {
  return text.replace(/(?<![\w\u200B])@/g, `${ZERO_WIDTH_SPACE}@`);
}

/** Neutralize, and prefix every line with `> ` so the text cannot pose as anything around it. */
export function quoteUntrusted(text: string): string {
  return neutralizeFileMentions(text)
    .split(/\r\n|\r|\n|\u0085|\u2028|\u2029/)
    .map((line) => `> ${line}`)
    .join('\n');
}
