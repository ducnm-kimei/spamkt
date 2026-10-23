// Turbopack loader: packages/*/src are NodeNext TypeScript, whose relative imports say './x.js'
// for './x.ts'. Turbopack has no extensionAlias, so those specifiers are rewritten to '.ts'.
module.exports = function workspaceSourceLoader(source) {
  return source.replace(
    /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]+)\.js\2/g,
    '$1$2$3.ts$2',
  );
};
