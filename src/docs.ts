/**
 * Documentation: Markdown and reStructuredText files, and anything under docs/: lathe's tier 0, unless risk.ts
 * finds agent instructions or CI configuration among them.
 */
export const isDoc = (file: string) => /\.(md|mdx|rst)$/i.test(file) || file.startsWith("docs/");
