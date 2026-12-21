/**
 * Documentation: Markdown files, and anything under docs/: lathe's tier 0, unless risk.ts finds agent
 * instructions or CI configuration among them. MDX is never documentation, under docs/ or not: it compiles
 * to code that runs when built (S18-1).
 */
export const isDoc = (file: string) => !/\.mdx$/i.test(file) && (/\.md$/i.test(file) || file.startsWith("docs/"));
