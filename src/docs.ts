/**
 * Documentation: Markdown and reStructuredText files, and anything under docs/: lathe's tier 0.
 */
export const isDoc = (file: string) => /\.(md|mdx|rst)$/i.test(file) || file.startsWith("docs/");
