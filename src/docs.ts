/**
 * Documentation: Markdown and reStructuredText files, and anything under docs/. lathe's tier 0, and
 * the CI's docs-only check, which runs before any install: this module imports nothing.
 */
export const isDoc = (file: string) => /\.(md|mdx|rst)$/i.test(file) || file.startsWith("docs/");
