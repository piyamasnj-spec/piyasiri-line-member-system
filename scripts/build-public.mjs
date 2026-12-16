import { cp, mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
// Netlify bundles Functions after build. Pin PR 7 without changing shared environment settings.
const appOrigin = 'https://deploy-preview-7--piyasiri-line-member-system.netlify.app';
const pin = process.env.CONTEXT === 'deploy-preview' &&
  process.env.DEPLOY_PRIME_URL === appOrigin && process.env.REVIEW_ID === '7' &&
  process.env.HEAD === 'manual-points-simple';
const transport = new URL('../netlify/functions/lib/firebase-rest.mjs', import.meta.url);
const source = await readFile(transport, 'utf8');
const marker = /^export const previewOrigin = '[^']*';$/m;
if (!marker.test(source)) throw new Error('Missing preview origin configuration');
await writeFile(transport, source.replace(marker, "export const previewOrigin = '" + (pin ? appOrigin : '') + "';"));

// Explicit allowlist: source, credentials, backups, rules and tests never enter the web root.
await mkdir(new URL('../dist/', import.meta.url), {
  recursive: true
});
for (const name of ['index.html']) await copyFile(new URL(`../${name}`, import.meta.url), new URL(`../dist/${name}`, import.meta.url));
for (const name of ['src', 'assets']) await cp(new URL(`../${name}`, import.meta.url), new URL(`../dist/${name}`, import.meta.url), {
  recursive: true
});

// Bind the test LIFF only to this site's Netlify preview, never an arbitrary host.
if (['deploy-preview', 'branch-deploy'].includes(process.env.CONTEXT) && process.env.DEPLOY_PRIME_URL) {
  const { hostname } = new URL(process.env.DEPLOY_PRIME_URL);
  if (/^(deploy-preview-\d+|manual-points-simple)--piyasiri-line-member-system\.netlify\.app$/.test(hostname)) {
    const path = new URL('../dist/index.html', import.meta.url);
    let html = (await readFile(path, 'utf8')).replace(/previewHostname: "[^"]+"/, 'previewHostname: "' + hostname + '"');
    const id = process.env.TEST_LIFF_ID;
    if (id) {
      if (!/^\d+-[A-Za-z0-9]+$/.test(id)) throw new Error('Invalid TEST_LIFF_ID');
      html = html.replace(/testId: "[^"]+"/, 'testId: "' + id + '"');
    }
    await writeFile(path, html);
  }
}
