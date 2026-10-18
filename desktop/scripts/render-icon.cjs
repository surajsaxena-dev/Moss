/**
 * Draw the icon of the app at each size, with Electron, off screen.
 * scripts/icon.mjs runs it: electron render-icon.cjs <icon.svg> <out folder> <size>...
 *
 * On the grid of macOS icons the body of the icon is 824 of 1024 points,
 * in the middle, with a soft shadow under it.
 */
const { app, BrowserWindow } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const args = process.argv.slice(process.argv.indexOf(__filename) + 1);
const [svgFile, outDir, ...sizes] = args;

function page(svg, size) {
  const body = (824 / 1024) * size;
  const offset = (100 / 1024) * size;
  const shadow = `drop-shadow(0 ${(10 / 1024) * size}px ${(10 / 1024) * size}px rgba(0, 0, 0, 0.3))`;
  const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:${size}px;height:${size}px;background:transparent;overflow:hidden}
img{position:absolute;left:${offset}px;top:${offset}px;width:${body}px;height:${body}px;filter:${size >= 64 ? shadow : 'none'}}
</style></head><body><img src="${src}" alt=""></body></html>`;
}

app.disableHardwareAcceleration();
app.dock?.hide();
// One window at a time: the app must not quit when a window closes.
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const svg = readFileSync(svgFile, 'utf8');
  for (const value of sizes) {
    const size = Number(value);
    const win = new BrowserWindow({
      width: size,
      height: size,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      webPreferences: { offscreen: true, javascript: false },
    });
    win.webContents.setFrameRate(1);
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(svg, size))}`);
    await new Promise((r) => setTimeout(r, 250));
    let image = await win.webContents.capturePage();
    const got = image.getSize();
    if (got.width !== size || got.height !== size)
      image = image.resize({ width: size, height: size, quality: 'best' });
    writeFileSync(join(outDir, `${size}.png`), image.toPNG());
    win.destroy();
  }
  app.quit();
});
