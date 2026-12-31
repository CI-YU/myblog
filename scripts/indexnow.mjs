/**
 * Tell IndexNow (Bing, Yandex, Seznam, Naver…) which pages changed, so they recrawl them soon.
 *
 *   node scripts/indexnow.mjs                 # every URL in the live sitemap
 *   node scripts/indexnow.mjs <url> <url>     # only these URLs
 *
 * Run it after GitHub Pages has deployed: the engines fetch the key file from the live site.
 * The key is public by design (it only proves the submitter controls the site).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = 'https://www.ci-yu.top';
const staticDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'static');
const keyFile = readdirSync(staticDir).find((f) => /^[0-9a-f]{32}\.txt$/.test(f));
if (!keyFile) throw new Error('No IndexNow key file (static/<32 hex>.txt) found');
const key = readFileSync(join(staticDir, keyFile), 'utf8').trim();

const fetchText = async (url) => {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status} ${res.statusText}`);
	return res.text();
};

const locs = (xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);

const fromSitemap = async () => {
	const xml = await fetchText(`${SITE}/sitemap.xml`);
	if (!xml.includes('<sitemapindex')) return locs(xml);
	const lists = await Promise.all(locs(xml).map(async (u) => locs(await fetchText(u))));
	return lists.flat();
};

const args = process.argv.slice(2);
const urls = args.length ? args : await fromSitemap();
if (!urls.length) throw new Error('No URLs to submit');
const bad = urls.filter((u) => !u.startsWith(`${SITE}/`) && u !== SITE);
if (bad.length) throw new Error(`Not on ${SITE}: ${bad.join(', ')}`);

// IndexNow accepts up to 10,000 URLs per request.
for (let i = 0; i < urls.length; i += 10_000) {
	const urlList = urls.slice(i, i + 10_000);
	const res = await fetch('https://api.indexnow.org/indexnow', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
		body: JSON.stringify({ host: new URL(SITE).host, key, keyLocation: `${SITE}/${keyFile}`, urlList }),
	});
	console.log(`IndexNow: ${urlList.length} URLs → HTTP ${res.status} ${res.statusText}`);
	if (res.status >= 400) {
		console.error(await res.text());
		process.exitCode = 1;
	}
}
