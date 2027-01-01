// node tools/start-picture.mjs [file]   Takes the picture on the first page of the app, of the sample figure as it lies here.
// The list of assets then knows which figure the picture shows. PORT=18454
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { rewrite } from './ledger.mjs';
import { openPage } from './page.mjs';

const HERE = import.meta.dirname;
const PICTURE = resolve(HERE, '../app/src/start.webp');
const [file = PICTURE] = process.argv.slice(2);
const sharp = createRequire(resolve(HERE, '../../../package.json'))('sharp');
const { page, close } = await openPage({ folder: 'start', sample: resolve(HERE, '../sample'), port: Number(process.env.PORT ?? 18454), cache: join(tmpdir(), 'start-picture'), viewport: { width: 768, height: 896 } });
try {
  await page.evaluate(() => window.welcome);
  const picture = await sharp(await page.screenshot()).webp({ quality: 80 }).toBuffer();
  writeFileSync(file, picture);
  if (file === PICTURE) rewrite({ 'packages/embodiment/app/src/start.webp': ['packages/embodiment/sample/figure.vrm'] });
  console.log(`${file}  ${picture.length} bytes`);
} finally {
  await close();
}
