/// <reference types="@sveltejs/kit" />

// Der Worker hat drei Aufgaben: Chrome/Edge erkennen die App nur mit einem
// registrierten Worker samt fetch-Handler als installierbar, Web Push kommt nur
// hier an -- und er haelt die App-Huelle vor, damit der Zettel offline startet.
// Die *Daten* des Zettels liegen nicht hier, sondern im localStorage
// (lib/offline.svelte.js); /api und das Admin-UI gehen immer ans Netz.

import { build, files, version } from '$service-worker';

const CACHE = `app-${version}`;

// Im Dev-Modus ist `build` leer: dann nichts vorhalten, sonst stuende eine
// alte Huelle zwischen Vite und dem Browser.
// '/' ist die SPA-Huelle: PocketBase liefert dort pb_public/index.html.
const REQUIRED = build.length ? [...build, '/'] : [];
const OPTIONAL = build.length ? files : [];
const PRECACHED = new Set([...REQUIRED, ...OPTIONAL]);

// So lange wartet ein Seitenaufruf aufs Netz, bevor die vorgehaltene Huelle
// kommt. Im Laden ist "ein Balken Empfang" haeufiger als "gar keiner", und dort
// haengt ein fetch sonst eine halbe Minute.
const NAVIGATE_TIMEOUT_MS = 3000;

self.addEventListener('install', (event) => {
	event.waitUntil(
		(async () => {
			const cache = await caches.open(CACHE);
			// Fehlt ein Chunk oder die Huelle (Install mitten im Deploy, build.sh
			// leert pb_public), scheitert der Install: der alte Worker samt seinem
			// vollstaendigen Cache bleibt, der Browser versucht es spaeter neu.
			// Sonst loeschte `activate` den alten Cache, und offline bliebe es weiss.
			// `reload`: am HTTP-Cache vorbei. Sonst kaeme kurz nach einem Deploy
			// womoeglich die alte index.html mit Verweisen auf alte Chunks hinein.
			await cache.addAll(REQUIRED.map((path) => new Request(path, { cache: 'reload' })));
			// Statische Dateien (Icons, Manifest) braucht der Start nicht.
			await Promise.allSettled(OPTIONAL.map((path) => cache.add(path)));
			await self.skipWaiting();
		})()
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			for (const key of await caches.keys()) {
				if (key !== CACHE) await caches.delete(key);
			}
			await self.clients.claim();
		})()
	);
});

/** Netz zuerst; offline, bei Zeitueberschreitung oder 5xx die vorgehaltene Huelle. */
async function navigate(request) {
	const shell = await caches.match('/', { cacheName: CACHE });
	if (!shell) return fetch(request);
	let timer;
	try {
		const response = await Promise.race([
			// `no-cache`: immer beim Server nachfragen. PocketBase schickt index.html
			// ohne Cache-Control, der Browser haelt sie dann heuristisch fuer frisch
			// und liefert sie aus dem HTTP-Cache -- auch offline, auch nach einem
			// Deploy, mit Verweisen auf Chunks, die es nicht mehr gibt (weisse Seite).
			fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' }),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error('timeout')), NAVIGATE_TIMEOUT_MS);
			})
		]);
		if (response.status >= 500) return shell;
		// Eine Navigation darf keine schon gefolgte Umleitung bekommen (Chrome zeigt
		// dann eine Fehlerseite) -- etwa PocketBase "/_" -> "/_/". Weitergeben.
		if (response.redirected) return Response.redirect(response.url, 302);
		return response;
	} catch {
		return shell;
	} finally {
		clearTimeout(timer);
	}
}

/** Gebaute Dateien tragen einen Hash im Namen: aus dem Cache, sonst Netz. */
async function precached(request, path) {
	const hit = await caches.match(path, { cacheName: CACHE });
	return hit ?? fetch(request);
}

self.addEventListener('fetch', (event) => {
	const { request } = event;
	if (request.method !== 'GET') return;
	const url = new URL(request.url);

	const ownApp =
		url.origin === self.location.origin &&
		!url.pathname.startsWith('/api/') &&
		!url.pathname.startsWith('/_/');

	if (ownApp && request.mode === 'navigate') {
		event.respondWith(navigate(request));
	} else if (ownApp && PRECACHED.has(url.pathname)) {
		event.respondWith(precached(request, url.pathname));
	} else {
		event.respondWith(fetch(request));
	}
});

// Eine neue Zeile auf dem Einkaufszettel. Die Nutzdaten kommen verschluesselt
// vom Server (pb/pb_hooks/push.pb.js) und stehen hier als JSON bereit.
self.addEventListener('push', (event) => {
	let data = {};
	try {
		data = event.data ? event.data.json() : {};
	} catch {
		// Push ohne oder mit fremder Nutzlast -- unten steht ein Ersatztext.
	}

	// Angezeigt werden *muss* etwas: das Abo laeuft mit userVisibleOnly, und
	// stumme Pushes entzieht der Browser sonst irgendwann ganz.
	const title = data.title || 'Einkaufsliste';

	event.waitUntil(
		self.registration.showNotification(title, {
			body: data.body || 'Es gibt etwas Neues auf dem Einkaufszettel.',
			icon: '/icon-192.png',
			// Ein Tag pro Eintrag: zwei neue Sachen ergeben zwei Meldungen, eine
			// Wiederholung desselben Pushes ersetzt die vorhandene.
			tag: data.tag,
			// Satzpause (training-lib.js): dieselbe Meldung soll beim naechsten
			// Mal wieder klingeln, und das Handy soll spuerbar brummen.
			renotify: Boolean(data.renotify && data.tag),
			vibrate: Array.isArray(data.vibrate) ? data.vibrate : undefined,
			data: { url: data.url || '/' }
		})
	);
});

// Antippen soll die schon offene App nach vorn holen, nicht ein zweites
// Fenster aufmachen.
self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const target = new URL(event.notification.data?.url || '/', self.location.origin);

	event.waitUntil(
		(async () => {
			const clients = await self.clients.matchAll({
				type: 'window',
				includeUncontrolled: true
			});

			for (const client of clients) {
				if (new URL(client.url).pathname === target.pathname) return client.focus();
			}
			if (clients.length > 0) {
				// Vorhandenes Fenster umleiten; navigate() ist nicht ueberall da.
				const client = clients[0];
				await client.navigate?.(target.href);
				return client.focus();
			}
			return self.clients.openWindow(target.href);
		})()
	);
});
