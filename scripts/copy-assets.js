// Copies non-TS assets (the chat webview HTML) into out/ so they're packaged
// and available at runtime via context.extensionPath.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'src', 'chat', 'webview.html');
const destDir = path.join(root, 'out', 'chat');
const dest = path.join(destDir, 'webview.html');

fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(src, dest);
console.log(`copied webview.html -> ${path.relative(root, dest)}`);
