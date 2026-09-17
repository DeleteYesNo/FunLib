/**
 * Creates a desktop shortcut for EroDeck with a custom .ico icon.
 * Usage: node create_shortcut.js
 */
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const { execSync } = require('child_process');

const BASE_DIR = __dirname;
const ICO_PATH = path.join(BASE_DIR, 'assets', 'erodeck.ico');
const PNG_SOURCE = path.join(BASE_DIR, 'public', 'favicon', 'eroDeckFavicon_512_Dark.png');

// ICO file format: header + directory entries + image data (PNG-encoded)
function buildIco(pngBuffers, sizes) {
  // ICO header: 6 bytes
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);      // reserved
  header.writeUInt16LE(1, 2);      // type: 1 = ICO
  header.writeUInt16LE(sizes.length, 4); // number of images

  // Each directory entry: 16 bytes
  const dirSize = sizes.length * 16;
  let dataOffset = 6 + dirSize;
  const dirEntries = [];

  for (let i = 0; i < sizes.length; i++) {
    const entry = Buffer.alloc(16);
    const s = sizes[i];
    entry.writeUInt8(s >= 256 ? 0 : s, 0);  // width (0 = 256)
    entry.writeUInt8(s >= 256 ? 0 : s, 1);  // height (0 = 256)
    entry.writeUInt8(0, 2);   // color palette
    entry.writeUInt8(0, 3);   // reserved
    entry.writeUInt16LE(1, 4);  // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(pngBuffers[i].length, 8);  // image size
    entry.writeUInt32LE(dataOffset, 12);            // offset
    dataOffset += pngBuffers[i].length;
    dirEntries.push(entry);
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffers]);
}

async function generateIco() {
  const sizes = [256, 128, 64, 48, 32, 16];
  const pngBuffers = [];

  for (const size of sizes) {
    const buf = await sharp(PNG_SOURCE)
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    pngBuffers.push(buf);
  }

  const ico = buildIco(pngBuffers, sizes);

  fs.mkdirSync(path.join(BASE_DIR, 'assets'), { recursive: true });
  fs.writeFileSync(ICO_PATH, ico);
  console.log(`ICO generated: ${ICO_PATH}`);
}

function createShortcut() {
  const desktop = path.join(process.env.USERPROFILE, 'Desktop');
  const shortcutPath = path.join(desktop, 'EroDeck.lnk').replace(/\//g, '\\');
  const batPath = path.join(BASE_DIR, 'start.bat').replace(/\//g, '\\');
  const icoPath = ICO_PATH.replace(/\//g, '\\');
  const workingDir = BASE_DIR.replace(/\//g, '\\');

  // Use PowerShell to create shortcut — points to start.bat which
  // uses %~dp0 to resolve its own directory, so only the shortcut
  // itself stores an absolute path.
  const ps = `
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut('${shortcutPath}')
$shortcut.TargetPath = '${batPath}'
$shortcut.WorkingDirectory = '${workingDir}'
$shortcut.IconLocation = '${icoPath}'
$shortcut.Description = 'EroDeck - Media Deck'
$shortcut.WindowStyle = 7
$shortcut.Save()
`.trim();

  execSync(`powershell -NoProfile -Command "${ps.replace(/\n/g, '; ').replace(/"/g, '\\"')}"`, { stdio: 'inherit' });

  console.log(`Shortcut created: ${shortcutPath}`);
  console.log(`  Target: ${batPath}`);
  console.log(`  Icon: ${icoPath}`);
}

async function main() {
  try {
    // Step 1: Generate ICO if not exists
    if (!fs.existsSync(ICO_PATH)) {
      console.log('Generating ICO from PNG...');
      await generateIco();
    } else {
      console.log('ICO already exists, skipping generation.');
    }

    // Step 2: Create desktop shortcut
    console.log('Creating desktop shortcut...');
    createShortcut();

    console.log('\nDone! You should see "EroDeck" on your desktop.');
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
}

main();
