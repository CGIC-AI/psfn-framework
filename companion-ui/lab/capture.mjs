// node lab/capture.mjs <folder> <name>=<query> ...   Takes pictures of the running lab on the real graphics card.
// A query such as "model=web&motion=twirl&at=1.2,1.6" takes one picture per moment; "speed=5" measures five seconds instead.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const [folder, ...jobs] = process.argv.slice(2);
if (!folder || jobs.length === 0) throw new Error('Needs a folder and at least one name=query.');
await mkdir(folder, { recursive: true });
const origin = process.env.LAB_ORIGIN ?? 'http://127.0.0.1:18431';
const open = free => chromium.launch({
  executablePath: process.env.CHROMIUM ?? '/usr/bin/google-chrome', headless: true,
  args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl-egl', ...(free ? ['--disable-frame-rate-limit', '--disable-gpu-vsync'] : [])],
});

async function take(job) {
  const [name, ...rest] = job.split('=');
  const query = new URLSearchParams(rest.join('='));
  const speed = Number(query.get('speed') ?? 0);
  const moments = (query.get('at') ?? '1.5').split(',').map(Number);
  const [width, height] = (query.get('size') ?? '900x1200').split('x').map(Number);
  for (const key of ['speed', 'at', 'size']) query.delete(key);
  query.set('bare', '1');
  const browser = await open(speed > 0);
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const complaints = new Set();
    page.on('console', message => { if (['error', 'warning'].includes(message.type()) && !message.text().includes('ReadPixels')) complaints.add(message.text().slice(0, 1500)); });
    page.on('pageerror', error => { complaints.add(error.stack ?? error.message); });
    await page.goto(`${origin}/companion-ui/lab/index.html?${query}`);
    const ready = await page.waitForSelector('body[data-ready]', { timeout: 25_000 }).then(() => true, () => false);
    if (!ready) {
      process.exitCode = 1;
      console.log(name, 'never became ready');
    } else if (speed) {
      console.log(name, JSON.stringify(await page.evaluate(seconds => new Promise((done) => {
        const times = [];
        let last = performance.now();
        const end = last + 1500 + seconds * 1000;
        requestAnimationFrame(function tick(now) {
          if (now > end - seconds * 1000) times.push(now - last);
          last = now;
          if (now < end) { requestAnimationFrame(tick); return; }
          times.sort((a, b) => a - b);
          const at = share => Number(times[Math.floor(times.length * share)].toFixed(2));
          done({ frames: times.length, mean: Number((times.reduce((sum, one) => sum + one, 0) / times.length).toFixed(2)), median: at(0.5), p95: at(0.95), p99: at(0.99), stats: window.lab.stage?.stats });
        });
      }), speed)));
    } else {
      let passed = 0;
      for (const moment of moments) {
        await page.waitForTimeout((moment - passed) * 1000);
        passed = moment;
        await page.screenshot({ path: join(folder, moments.length > 1 ? `${name}-${moment}.png` : `${name}.png`) });
      }
      console.log(name, 'done');
    }
    for (const complaint of complaints) console.log('  !', complaint);
  } finally { await browser.close(); }
}

// Speed is measured alone; pictures do not mind company.
const timed = jobs.filter(job => /[=&]speed=/u.test(job));
const pictures = jobs.filter(job => !timed.includes(job));
await Promise.all([0, 1, 2, 3].map(async () => { for (let job = pictures.shift(); job; job = pictures.shift()) await take(job); }));
for (const job of timed) await take(job);
