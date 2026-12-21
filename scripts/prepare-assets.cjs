const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

async function main() {
  const svgPath = path.join(__dirname, '..', 'public', 'icon.svg');
  const svg = fs.readFileSync(svgPath);
  fs.mkdirSync(path.join(__dirname, '..', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(__dirname, '..', 'public'), { recursive: true });

  await sharp(svg).resize(1024, 1024).png().toFile(path.join(__dirname, '..', 'assets', 'icon-only.png'));
  await sharp({
    create: { width: 2732, height: 2732, channels: 4, background: '#000000' }
  }).composite([{
    input: await sharp(svg).resize(900, 900).png().toBuffer(),
    gravity: 'centre'
  }]).png().toFile(path.join(__dirname, '..', 'assets', 'splash.png'));

  await sharp(svg).resize(192, 192).png().toFile(path.join(__dirname, '..', 'public', 'icon-192.png'));
  await sharp(svg).resize(512, 512).png().toFile(path.join(__dirname, '..', 'public', 'icon-512.png'));
}
main().catch(error => { console.error(error); process.exit(1); });
