/**
 * Kugou for Sheem - plays tracks from Kugou Music via the kxwa gateway.
 * Given a song from Sheem (Deezer id, title, artist), it searches Kugou,
 * picks the same recording, and returns playable audio links, best first.
 *
 * Search uses the public Kugou mobile API; audio comes from the kxwa.top
 * unified gateway, which returns direct CDN links (FLAC when available).
 *
 * The routing and matching below are adapted from the Sheem addon kit
 * (MIT License, Copyright (c) 2026 The Sheem authors), kept inline so this
 * single file is the whole addon and can be read on its own.
 */

const PROTOCOL = 1;
const HEADERS = { 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
const reply = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
	status,
	headers: { ...HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': cache }
});

/** Throw this from a handler to answer with a status, e.g. new Failed(401, 'Wrong password'). */
class Failed extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

const number = (v) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Read the song Sheem is asking about. */
function wanted(q) {
	return {
		id: q.get('id') || undefined,
		isrc: q.get('isrc')?.toUpperCase() || undefined,
		deezer: q.get('deezer') || undefined,
		title: q.get('title') ?? '',
		artists: q.getAll('artist').filter(Boolean),
		album: q.get('album') || undefined,
		duration: number(q.get('duration')),
		track: number(q.get('track')),
		disc: number(q.get('disc')),
		year: number(q.get('year')),
		explicit: q.has('explicit') ? q.get('explicit') === '1' : undefined
	};
}

/** Turn handlers into a web server: addon({...}).fetch(request) returns a Response. */
function addon({ manifest, stream, cache = {} }) {
	const age = (k, or) => `private, max-age=${cache[k] ?? or}`;
	const routes = {
		manifest: async () => reply({ sheem: PROTOCOL, ...manifest }, 200, age('manifest', 300)),
		stream: async (u) => reply({ streams: (await stream(wanted(u.searchParams))) ?? [] }, 200, age('stream', 0))
	};
	return {
		/** @param {Request} request */
		async fetch(request) {
			if (request.method === 'OPTIONS') {
				return new Response(null, {
					status: 204,
					headers: {
						...HEADERS,
						'access-control-allow-methods': 'GET',
						'access-control-allow-headers': '*',
						'access-control-allow-private-network': 'true',
						'access-control-max-age': '86400'
					}
				});
			}
			if (request.method !== 'GET') return reply({ error: 'Only GET' }, 405);
			const url = new URL(request.url);
			try {
				const last = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
				const route = last === 'manifest.json' ? routes.manifest : last === 'stream' ? routes.stream : null;
				if (route) return await route(url);
				return reply({ error: 'Not found' }, 404);
			} catch (e) {
				if (e instanceof Failed) return reply({ error: e.message }, e.status);
				console.error(e);
				return reply({ error: 'Something went wrong in this addon' }, 500);
			}
		}
	};
}

/* ---- Matching, adapted from the Sheem addon kit (MIT, Copyright (c) 2026 The Sheem authors). ---- */

/** Letters and digits only, no accents, lower case. Works for any script. */
const plain = (s) => (s ?? '')
	.normalize('NFKD')
	.replace(/\p{M}/gu, '')
	.toLowerCase()
	.replace(/&/g, ' and ')
	.replace(/['\p{Pf}`]/gu, '')
	.replace(/[^\p{L}\p{N}]+/gu, ' ')
	.trim();

// Words that make it a different recording, so both sides must agree on them.
const VERSIONS = {
	live: /\blive\b/,
	remix: /\b(re)?mix(ed)?\b/,
	acoustic: /\bacoustic\b/,
	instrumental: /\binstrumental\b/,
	karaoke: /\bkaraoke\b/,
	demo: /\bdemo\b/,
	slowed: /\bslowed\b/,
	sped: /\b(sped|speed) up\b/,
	cover: /\bcover\b/,
	acapella: /\ba ?cappella\b|\bacapella\b/,
	orchestral: /\borchestral\b/
};
const NOISE = new RegExp(
	'\\b(feat|ft|featuring|with|remaster(ed)?|deluxe|expanded|anniversary|explicit|clean|bonus' +
	'|album version|single version|original mix|stereo|mono|from|official|lyrics|visualizer)\\b',
	'i'
);

const people = (list) => new Set((list ?? [])
	.flatMap((a) => [a, ...a.split(/\s*(?:,|;|\/|&|\bfeat\.?|\bft\.?|\bx\b|\band\b)\s*/i)])
	.map(plain)
	.filter(Boolean));

/** Drop a leading "Artist - " / "Artist " prefix when it matches a wanted artist. */
function stripArtist(title, artists) {
	const dash = title.lastIndexOf(' - ');
	if (dash > 0) {
		const left = title.slice(0, dash);
		const right = title.slice(dash + 3);
		const leftPeople = people([left]);
		const wantPeople = people(artists);
		if (wantPeople.size && [...wantPeople].every((a) => leftPeople.has(a))) {
			return right;
		}
		if (leftPeople.size && [...leftPeople].every((a) => wantPeople.has(a))) {
			return right;
		}
	}
	const t = plain(title);
	for (const a of artists ?? []) {
		const p = plain(a);
		if (!p || p === t) continue;
		const m = new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[^\\p{L}\\p{N}]|$)', 'u').exec(t);
		if (m) return title.slice(m[0].length).trim();
	}
	return title;
}

/** Split a title into its core and what kind of version it is. */
function parse(title, wantArtists = []) {
	const extra = [];
	let core = (title ?? '').replace(/\s*[([]([^)\]]*)[)\]]/g, (all, inner) => {
		const p = plain(inner);
		if (NOISE.test(inner) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(inner);
			return ' ';
		}
		return all;
	});
	core = core.replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '');
	core = core.replace(/\s+-\s+([^-]+)$/, (all, tail) => {
		const p = plain(tail);
		if (NOISE.test(tail) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(tail);
			return '';
		}
		return all;
	});
	core = stripArtist(core, wantArtists);
	const tail = plain(extra.join(' ')).replace(/\boriginal mix\b/, '');
	return {
		core: plain(core) || plain(title),
		versions: Object.keys(VERSIONS).filter((k) => VERSIONS[k].test(tail)).join()
	};
}

/**
 * Pick the candidate that is the same recording, or null. An ISRC match wins outright;
 * otherwise title, version, artist and length must all agree.
 */
function match(want, candidates) {
	const code = (s) => String(s).replace(/[^a-z0-9]/gi, '').toUpperCase();
	if (want.isrc) {
		const hit = candidates.find((c) => [c.isrc].flat().some((x) => x && code(x) === code(want.isrc)));
		if (hit) return hit;
	}
	const w = parse(want.title, want.artists), who = people(want.artists), album = parse(want.album).core;
	// Audio catalogs match duration tightly; allow a slightly wider window.
	const maxOff = want.duration ? Math.max(6, want.duration * 0.08) : null;
	let best = null, top = 0;
	for (const c of candidates) {
		const p = parse(c.title, want.artists);
		if (!w.core || p.versions !== w.versions) continue;
		const coreMatch = p.core === w.core
			|| (w.core.length >= 4 && p.core.startsWith(w.core + ' '))
			|| (p.core.length >= 4 && w.core.startsWith(p.core + ' '));
		if (!coreMatch) continue;
		if (who.size && ![...people(c.artists)].some((a) => who.has(a))) continue;
		const off = want.duration && c.duration ? Math.abs(want.duration - c.duration) : null;
		if (off !== null && maxOff !== null && off > maxOff) continue;
		const score = 1
			+ (album && parse(c.album).core === album ? 3 : 0)
			+ (off === null ? 0 : Math.max(0, 2 - off / 8))
			+ (plain(c.title) === plain(want.title) ? 1 : 0)
			+ (p.core === w.core ? 2 : 0);
		if (score > top) {
			top = score;
			best = c;
		}
	}
	return best;
}

/* ---- Kugou ---- */

const KG_SEARCH = 'https://mobiles.kugou.com/api/v3/search/song';
const KG_UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36';

async function getJson(url) {
	let res;
	try {
		res = await fetch(url, {
			headers: { Accept: 'application/json', 'User-Agent': KG_UA },
			signal: AbortSignal.timeout(10000)
		});
	} catch {
		throw new Failed(502, 'Kugou did not answer');
	}
	if (!res.ok) throw new Failed(502, `Kugou answered ${res.status}`);
	return res.json();
}

/** Search Kugou and shape results as candidates for `match`. */
async function kgSearch(query, limit = 20) {
	const data = await getJson(`${KG_SEARCH}?format=json&keyword=${encodeURIComponent(query)}&page=1&pagesize=${limit}`);
	const rows = data?.data?.info ?? [];
	return rows.map((r) => ({
		// sqhash is the lossless hash; hash is the standard one. Prefer sqhash.
		mid: r.sqhash || r.hash,
		title: r.songname_original || r.songname || '',
		artists: [r.singername].filter(Boolean),
		album: r.album_name || undefined,
		duration: number(r.duration) ? Math.round(Number(r.duration)) : undefined,
		// pay_type 1 = free, 2/3 = VIP. sqhash exists only for lossless.
		quality: r.sqhash ? 'flac' : 'mp3',
		pay: r.pay_type,
		raw: r
	}));
}

/** Ask the kxwa gateway for a playable URL for a Kugou songmid. */
async function kgStream(mid, quality = 'flac') {
	const data = await getJson(`https://yy.kxwa.top/lx/api/?source=kg&songmid=${encodeURIComponent(mid)}&quality=${quality}`);
	if (data?.code !== 200 || !data?.url) return null;
	const fmt = data.format === 'flac' ? 'flac' : 'mp3';
	return [{
		url: data.url.replace(/^http:/, 'https:'),
		format: fmt,
		bitrate: fmt === 'flac' ? undefined : 320,
		label: data.quality || fmt,
		expires: Math.floor(Date.now() / 1000) + 3600
	}];
}

/** Fill the fields Sheem did not send from the Deezer track. */
async function resolveWant(want) {
	if (!want.deezer) return want;
	const dz = await getJson(`https://api.deezer.com/track/${encodeURIComponent(want.deezer)}`).catch(() => null);
	if (!dz || dz.error) return want;
	return {
		...want,
		title: want.title || dz.title || '',
		artists: want.artists?.length ? want.artists : [dz.artist?.name].filter(Boolean),
		album: want.album || dz.album?.title,
		duration: want.duration || dz.duration,
		isrc: want.isrc || dz.isrc
	};
}

/** Find the Kugou song that is the same recording, or null. */
async function findSong(want) {
	const title = parse(want.title, want.artists).core;
	if (!title) return null;
	const queries = [[title, want.artists?.[0]].filter(Boolean).join(' '), title];
	for (const query of [...new Set(queries)]) {
		const found = match(want, await kgSearch(query));
		if (found) return found;
	}
	return null;
}

export default addon({
	manifest: {
		id: 'com.deeeeone.kugou',
		name: 'Kugou',
		version: '1.0.0',
		description: 'Play songs from Kugou Music, matched by Deezer track',
		resources: ['stream']
	},
	async stream(want) {
		const w = await resolveWant(want);
		if (!w.title) return [];
		const song = await findSong(w);
		if (!song?.mid) return [];
		// Try lossless first, fall back to standard quality. The kxwa gateway is
		// rate-limited and flaky, so retry each quality a couple of times.
		for (const q of ['flac', 'mp3']) {
			for (let attempt = 0; attempt < 3; attempt++) {
				const s = await kgStream(song.mid, q).catch(() => null);
				if (s) return s;
				await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
			}
		}
		return [];
	}
});
