import { pb } from './pocketbase.svelte.js';
import { maybeFly } from './easteregg.svelte.js';
import { households } from './households.svelte.js';
import {
	readCache,
	writeCache,
	isNetworkError,
	network,
	reportNetworkOk,
	reportNetworkTrouble,
	OFFLINE_MESSAGE
} from './offline.svelte.js';

// Relations mitladen, sonst steht in der Zeile nur eine Record-ID.
const EXPAND = 'added_by,done_by';

/**
 * Anzeigename eines expandierten Users; leer, wenn die Relation nicht gesetzt ist.
 * `name` ist fuer alle sichtbar, `email` nur bei `emailVisibility` bzw. beim eigenen
 * Record -- ohne Fallback stuende bei fremden Accounts ohne Namen gar nichts da.
 */
export function userLabel(user) {
	if (!user) return '';
	return user.name || user.email?.split('@')[0] || 'Jemand';
}

/** PocketBase-Zeitstempel ("2026-09-03 19:41:30.123Z") zu einem Date; null wenn unbrauchbar. */
function parseStamp(value) {
	if (!value) return null;
	// Ohne das "T" liest Safari den Zeitstempel nicht.
	const date = new Date(String(value).replace(' ', 'T'));
	return Number.isNaN(date.getTime()) ? null : date;
}

/** Nur der Tag, ausgeschrieben -- fuer Angaben, bei denen die Uhrzeit belanglos ist. */
export function formatDate(value) {
	const date = parseStamp(value);
	if (!date) return '';
	return date.toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** Zeitstempel kurz und deutsch, mit Uhrzeit ("heute 19:41", "3. Sep 19:41"). */
export function formatWhen(value) {
	const date = parseStamp(value);
	if (!date) return '';

	const today = new Date();
	const sameDay =
		date.getFullYear() === today.getFullYear() &&
		date.getMonth() === today.getMonth() &&
		date.getDate() === today.getDate();

	const time = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
	if (sameDay) return `heute ${time}`;

	const sameYear = date.getFullYear() === today.getFullYear();
	const day = date.toLocaleDateString('de-DE', {
		day: 'numeric',
		month: 'short',
		year: sameYear ? undefined : 'numeric'
	});
	return `${day} ${time}`;
}

// Ein einziges reaktives Objekt. Bewusst ein Objekt statt eines exportierten
// `let`, weil Svelte 5 den Re-Export einer neu zugewiesenen $state-Variablen
// nicht erlaubt -- und weil so ausschliesslich einzelne Items mutiert werden.
export const store = $state({
	items: [],
	loading: true,
	error: null,
	// Abhak-Aenderungen, die offline gemacht wurden und noch nicht beim Server sind.
	pending: 0
});

// Bewusst *kein* $state: syncItems() laeuft in einem $effect, und jeder reaktive
// Lesezugriff dort macht den Effekt von dem abhaengig, was sein eigener
// Ladevorgang anschliessend schreibt -- Endlosschleife aus Request und Neustart.
// Haelt den Haushalt, dessen Liste in `store.items` steht (vom Server oder aus
// dem Offline-Stand); leer, solange dort keine steht.
let loadedFor = '';

// --- Offline-Stand -----------------------------------------------------------

const itemsKey = (householdId) => `items.${householdId}`;

/** Die Liste des aktuellen Haushalts fuer offline merken. Nie synchron aus einem $effect. */
function persist() {
	// Nach dem Abmelden nichts mehr zurueckschreiben, was logout() gerade geloescht
	// hat. Ein bloss abgelaufenes Token (offline, pocketbase.svelte.js) zaehlt nicht.
	if (loadedFor && pb.authStore.record) writeCache(itemsKey(loadedFor), $state.snapshot(store.items));
}

// Warteschlange: itemId -> { user, done, base, at }. Pro Eintrag nur der
// *Zielzustand*, kein "umschalten" -- zweimal getippt ueberschreibt sich, und ein
// doppelt gesendeter Eintrag kippt nichts zurueck. `base` ist der Stand vor dem
// ersten noch nicht gesendeten Tipp. Jeder Haken laeuft hier durch, auch online:
// erst gespeichert, dann gesendet -- so ueberlebt er einen haengenden Request,
// waehrend dessen das Handy die App beendet.
const PENDING_KEY = 'pending';

// Nach so langer Zeit ist ein Haken eher ein Irrtum als eine Auskunft: der
// Artikel steht womoeglich laengst wieder auf dem Zettel.
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Ausweichstelle, wenn der localStorage nicht schreibbar ist (voll, gesperrt):
// dann gilt die Warteschlange eben nur bis zum Neuladen.
let pendingFallback = null;

function readPending() {
	return pendingFallback ?? readCache(PENDING_KEY) ?? {};
}

/** Eintrag, der nicht (mehr) gesendet werden soll: zu alt oder nur hin und zurueck getippt. */
function stale(entry) {
	return entry.done === entry.base || Date.now() - entry.at > PENDING_MAX_AGE_MS;
}

/** Nur die eigenen zaehlen: Eintraege eines anderen Accounts verwirft flushPending(). */
function countOwn(pending) {
	const me = pb.authStore.record?.id;
	return Object.values(pending).filter((e) => e.user === me).length;
}

function writePending(pending) {
	pendingFallback = writeCache(PENDING_KEY, pending) ? null : pending;
	store.pending = countOwn(pending);
}

/**
 * Gesendet, aber inzwischen neu getippt: der Server hat jetzt `base`. Ohne das
 * hielte ein schnelles Hin und Zurueck den neuen Tipp fuer "nichts geaendert"
 * und schickte ihn nicht -- obwohl der erste schon beim Server ist.
 */
function rebasePending(itemId, base) {
	const pending = readPending();
	if (!pending[itemId]) return;
	pending[itemId].base = base;
	writePending(pending);
}

function queueToggle(itemId, userId, done, base) {
	const pending = readPending();
	const prev = pending[itemId];
	pending[itemId] = {
		user: userId,
		done,
		base: prev?.user === userId ? prev.base : base,
		at: Date.now()
	};
	writePending(pending);
}

/** Eintrag entfernen; mit `at` nur, wenn er seitdem nicht neu gesetzt wurde. */
function dropPending(itemId, at) {
	const pending = readPending();
	if (!pending[itemId] || (at !== undefined && pending[itemId].at !== at)) return;
	delete pending[itemId];
	writePending(pending);
}

/** Offline-Haken auf einen Record vom Server (oder aus dem Offline-Stand) legen. */
function withPending(record, pending = readPending()) {
	const entry = pending[record.id];
	const me = pb.authStore.record ?? null;
	if (!entry || entry.user !== me?.id) return record;
	record.done = entry.done;
	record.done_by = entry.done ? entry.user : '';
	record.expand = { ...(record.expand ?? {}), done_by: entry.done && me?.id === entry.user ? me : undefined };
	return record;
}

// Was beim Server angekommen ist, waehrend eine Liste noch geladen wurde: deren
// Antwort kann aelter sein als das Senden und haette sonst das letzte Wort.
// id -> { seq, record }; syncItems() nimmt alles mit seq > Stand beim Start.
let sentSeq = 0;
const sent = new Map();

function noteSent(record) {
	sent.set(record.id, { seq: ++sentSeq, record });
}

// Laeuft gerade ein Senden, merkt sich ein weiterer Aufruf nur, dass danach
// nochmal gelesen werden muss -- so geht immer nur ein Request pro Zeile raus,
// in der Reihenfolge der Tipps.
let running = null;
let flushAgain = false;
let retryTimer = null;
let retryDelay = 5000;

// Ohne Netz haengt ein fetch bei "einem Balken" minutenlang; danach gilt der
// Request als gescheitert und wird spaeter wiederholt.
const SEND_TIMEOUT_MS = 15000;

function timeoutSignal(ms) {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), ms);
	return controller.signal;
}

/** Nochmal versuchen, solange die App offen ist -- mit wachsendem Abstand bis 1 min. */
function scheduleRetry() {
	clearTimeout(retryTimer);
	// Offline meldet sich das `online`-Event von selbst.
	if (!network.online) return;
	retryTimer = setTimeout(() => {
		retryTimer = null;
		flushPending();
	}, retryDelay);
	retryDelay = Math.min(retryDelay * 2, 60000);
}

/**
 * Die Warteschlange an den Server schicken. Bricht beim ersten Netzfehler ab und
 * versucht es spaeter erneut (Timer, wieder online, App wieder im Vordergrund,
 * der naechste Tipp). Das Promise endet erst, wenn auch ein waehrenddessen
 * angestossener Durchlauf fertig ist.
 */
export function flushPending() {
	if (running) {
		flushAgain = true;
		return running;
	}
	running = (async () => {
		do {
			flushAgain = false;
			await flushOnce();
		} while (flushAgain);
	})().finally(() => {
		running = null;
	});
	return running;
}

async function flushOnce() {
	const me = pb.authStore.record?.id;
	// Abgelaufenes Token: erst nach dem naechsten Login senden.
	if (!me || !pb.authStore.isValid) return;
	const queue = readPending();
	if (!Object.values(queue).some((e) => e.user === me)) return;
	let retry = false;
	try {
		for (const [id, entry] of Object.entries(queue)) {
			// Inzwischen neu getippt oder schon gesendet? Dann gilt der neuere Stand.
			if (readPending()[id]?.at !== entry.at) continue;
			// Von einem anderen Account am selben Geraet: liegen lassen, bis der sich
			// wieder anmeldet. Abmelden raeumt sie ab (logout()).
			if (entry.user !== me) continue;
			// Hin und zurueck getippt oder zu alt: nicht senden, sonst ueberschriebe
			// das, was andere inzwischen gesetzt haben. Das naechste Laden zeigt den
			// Stand vom Server.
			if (stale(entry)) {
				dropPending(id, entry.at);
				continue;
			}
			try {
				const record = await pb.collection('items').update(
					id,
					{ done: entry.done, done_by: entry.done ? me : '' },
					{ expand: EXPAND, requestKey: null, signal: timeoutSignal(SEND_TIMEOUT_MS) }
				);
				reportNetworkOk();
				noteSent(record);
				dropPending(id, entry.at);
				// Schon wieder getippt? Dann hat der Server jetzt diesen Stand als Basis.
				if (readPending()[id]) rebasePending(id, entry.done);
				// Nur uebernehmen, wenn nicht schon wieder getippt wurde.
				const idx = store.items.findIndex((i) => i.id === id);
				if (idx > -1 && !readPending()[id]) store.items[idx] = record;
			} catch (err) {
				// Abbruch kommt hier nur vom eigenen Timeout (requestKey: null). 5xx
				// und 429 sind voruebergehend -- etwa Caddys 502 waehrend eines Deploys.
				const status = err?.status ?? 0;
				if (isNetworkError(err) || err?.isAbort || status >= 500 || status === 429) {
					reportNetworkTrouble();
					retry = true;
					break;
				}
				// Token abgelaufen: nach dem neuen Login geht es weiter, nicht verwerfen.
				if (err?.status === 401) break;
				dropPending(id, entry.at);
				const idx = store.items.findIndex((i) => i.id === id);
				if (err?.status === 404) {
					// Inzwischen geloescht ("Aufraeumen" auf einem anderen Geraet).
					if (idx > -1) store.items.splice(idx, 1);
					continue;
				}
				store.error = err?.message ?? 'Speichern fehlgeschlagen';
				// Den Stand vom Server zurueckholen, sonst zeigt die Zeile einen Haken,
				// den es nicht gibt.
				if (idx > -1) {
					try {
						const fresh = await pb
							.collection('items')
							.getOne(id, { expand: EXPAND, requestKey: null });
						const at = store.items.findIndex((i) => i.id === id);
						if (at > -1 && !readPending()[id]) store.items[at] = fresh;
					} catch {
						// Wenigstens auf den Stand vor dem Tippen zurueck; den Rest
						// bringt das naechste Laden.
						const row = store.items.find((i) => i.id === id);
						if (row && !readPending()[id] && row.done !== entry.base) {
							row.done = entry.base;
							if (!entry.base) {
								row.done_by = '';
								row.expand = { ...(row.expand ?? {}), done_by: undefined };
							}
						}
					}
				}
			}
		}
	} finally {
		persist();
	}
	if (retry) {
		scheduleRetry();
	} else {
		clearTimeout(retryTimer);
		retryDelay = 5000;
	}
}

// Senden nicht nur von der Listenseite aus: Nav.svelte importiert dieses Modul,
// die Ausloeser gelten damit app-weit.
if (typeof window !== 'undefined') {
	window.addEventListener('online', () => flushPending());
	// Zurueck im Vordergrund kann das Netz wieder da sein, ohne dass der Browser
	// ein `online` gemeldet hat.
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') flushPending();
	});
	// Ein anderer Tab hat die Warteschlange geaendert.
	window.addEventListener('storage', (e) => {
		if (e.key === null || e.key.endsWith(`.${PENDING_KEY}`)) store.pending = countOwn(readPending());
	});
	// Beim Start: was beim letzten Mal liegen blieb.
	store.pending = countOwn(readPending());
	setTimeout(() => flushPending(), 0);
}

/** Eigene Haken, die noch nicht beim Server sind -- frisch gelesen, nicht aus `store`. */
export function pendingCount() {
	return countOwn(readPending());
}

// --- Laden und Realtime --------------------------------------------------------

/**
 * Laedt die Liste eines Haushalts und haengt die Realtime-Subscription an.
 * Aufruf aus einem $effect heraus; der Rueckgabewert ist das Teardown.
 * Steht ein Offline-Stand bereit, ist die Liste sofort da und wird danach vom
 * Server ersetzt; offline bleibt es bei ihm.
 */
export function syncItems(householdId) {
	let cancelled = false;
	store.error = null;
	const pending = readPending();
	store.pending = countOwn(pending);
	// Kein $state, also keine Abhaengigkeit des aufrufenden $effect.
	const sentBefore = sentSeq;

	// Nur beim ersten Laden "Lade …" zeigen: beim Zurueckkehren von einer anderen
	// Seite stehen die Eintraege noch da und wuerden sonst kurz nach unten springen.
	// Nach einem Wechsel des Haushalts gehoeren sie aber nicht mehr hierher.
	if (loadedFor !== householdId) {
		const cached = readCache(itemsKey(householdId));
		store.items = Array.isArray(cached) ? cached.map((r) => withPending(r, pending)) : [];
		loadedFor = Array.isArray(cached) ? householdId : '';
	}
	store.loading = loadedFor !== householdId;

	// Abgelaufenes Token, offline weiter nutzbar (pocketbase.svelte.js): nur den
	// Offline-Stand zeigen. Der Server nimmt ein abgelaufenes Token als Gast und
	// liefert eine leere Liste -- die ueberschriebe sonst den Offline-Stand.
	if (!pb.authStore.isValid) {
		store.loading = false;
		if (loadedFor !== householdId) {
			store.error = 'Keine Verbindung, und auf diesem Gerät ist noch kein Stand gespeichert.';
		}
		return () => {};
	}

	const filter = pb.filter('household = {:h}', { h: householdId });

	pb.collection('items')
		.getFullList({ sort: 'created', expand: EXPAND, filter })
		.then((loaded) => {
			if (cancelled) return;
			reportNetworkOk();
			// Waehrend des Ladens Gesendetes ist neuer als diese Antwort.
			const records = loaded.map((r) => {
				const s = sent.get(r.id);
				return s && s.seq > sentBefore ? s.record : r;
			});
			// Offline-Haken gegen den Server abgleichen. Verworfen wird, was der
			// Server schon so hat, ein Hin-und-zurueck-Tippen (Ziel = Ausgangsstand)
			// und was aelter als einen Tag ist (`stale`): das soll eine Aenderung
			// anderer nicht ueberschreiben. Sonst gewinnt der
			// eigene Haken -- wer im Laden abhakt, weiss es am besten. Bewusst kein
			// Vergleich mit `updated`: das aendert sich auch bei Name oder Notiz.
			const queue = readPending();
			for (const r of records) {
				const entry = queue[r.id];
				if (!entry) continue;
				if (entry.done === r.done || stale(entry)) dropPending(r.id, entry.at);
			}
			const left = readPending();
			store.items = records.map((r) => withPending(r, left));
			store.loading = false;
			loadedFor = householdId;
			persist();
			flushPending();
		})
		.catch((err) => {
			if (cancelled) return;
			if (isNetworkError(err)) {
				reportNetworkTrouble();
				// Mit Offline-Stand steht die Liste schon da; den Hinweis zeigt die Seite.
				if (loadedFor !== householdId) {
					store.error = 'Keine Verbindung, und auf diesem Gerät ist noch kein Stand gespeichert.';
				}
			} else {
				store.error = err?.message ?? 'Laden fehlgeschlagen';
			}
			store.loading = false;
		});

	// Der Filter spart die Events der anderen Haushalte, in denen man Gast ist;
	// die Pruefung im Callback haelt, falls ein Event trotzdem durchkommt.
	pb.collection('items')
		.subscribe(
			'*',
			(e) => {
				if (e.record.household !== householdId) return;
				const items = store.items;
				const idx = items.findIndex((x) => x.id === e.record.id);
				// Ein noch nicht gesendeter eigener Haken bleibt sichtbar.
				const record = withPending(e.record);

				if (e.action === 'create') {
					// idx > -1 heisst: wir haben das Item lokal schon optimistisch eingefuegt.
					if (idx === -1) items.push(record);
					else items[idx] = record;
				} else if (e.action === 'update') {
					if (idx > -1) items[idx] = record;
					else items.push(record);
				} else if (e.action === 'delete') {
					if (idx > -1) items.splice(idx, 1);
					dropPending(e.record.id);
				}
				persist();
			},
			{ expand: EXPAND, filter }
		)
		// Offline scheitert schon der Verbindungsaufbau. Neu angemeldet wird ueber
		// `network.reconnects` (+page.svelte): beim `online`-Event oder nach dem
		// Wiederholungs-Timer.
		.catch(reportNetworkTrouble);

	return () => {
		cancelled = true;
		pb.collection('items').unsubscribe('*').catch(() => {});
	};
}

/** `category` ist die ID einer Kategorie des aktiven Haushalts; leer = ohne. */
export async function addItem(name, category = '') {
	const trimmed = name.trim();
	if (!trimmed) return;

	let record;
	try {
		record = await pb.collection('items').create(
			{
				name: trimmed,
				category: category || '',
				done: false,
				added_by: pb.authStore.record?.id ?? '',
				household: households.activeId
			},
			{ expand: EXPAND }
		);
	} catch (err) {
		throw isNetworkError(err) ? new Error(OFFLINE_MESSAGE) : err;
	}

	if (!store.items.some((i) => i.id === record.id)) store.items.push(record);
	persist();

	// Osterei: nur beim Anlegenden, nicht ueber die Realtime-Subscription -- sonst
	// wuerfelt jedes Geraet fuer denselben Eintrag noch einmal mit.
	maybeFly();
}

/**
 * Optimistisch abhaken: erst lokal und in die Warteschlange, dann senden
 * (flushPending). Lehnt der Server ab, holt flushPending() den Stand zurueck
 * und meldet den Fehler; ohne Netz wartet der Haken.
 */
export function toggleItem(item) {
	const me = pb.authStore.record ?? null;
	if (!me) return;
	const done = !item.done;

	queueToggle(item.id, me.id, done, item.done);
	// Der eigene User steht schon im authStore, also kann der Name sofort stehen.
	item.done = done;
	item.done_by = done ? me.id : '';
	item.expand = { ...(item.expand ?? {}), done_by: done ? me : undefined };
	persist();
	flushPending();
}

export async function deleteItem(item) {
	const idx = store.items.findIndex((i) => i.id === item.id);
	const removed = idx > -1 ? store.items.splice(idx, 1)[0] : null;

	try {
		await pb.collection('items').delete(item.id);
		dropPending(item.id);
		persist();
	} catch (err) {
		if (removed && !store.items.some((i) => i.id === removed.id)) {
			store.items.splice(idx, 0, removed);
		}
		store.error = isNetworkError(err) ? OFFLINE_MESSAGE : (err?.message ?? 'Löschen fehlgeschlagen');
	}
}

export async function clearDone() {
	const done = store.items.filter((i) => i.done);
	for (const item of done) {
		await deleteItem(item);
	}
}

/** Maximale Laenge von `note` -- muss mit Migration 1756000006 uebereinstimmen. */
export const NOTE_MAX = 2000;

/**
 * Ein einzelnes Item vom Server holen. Die Detailseite kann nicht aus `store`
 * lesen: wird sie direkt geladen (Reload, Lesezeichen), lief syncItems() nie.
 */
export function loadItem(id) {
	return pb.collection('items').getOne(id, { expand: EXPAND });
}

/**
 * Titel und Beschreibung speichern. Aktualisiert den Store gleich mit, damit
 * die Liste beim Zurueckgehen nicht erst auf das Realtime-Event warten muss --
 * beim Verlassen der Listenseite ist die Subscription abgemeldet.
 */
export async function saveItemDetails(id, { name, note }) {
	const record = await pb.collection('items').update(
		id,
		{ name: name.trim(), note: note.trim() },
		{ expand: EXPAND }
	);

	const idx = store.items.findIndex((i) => i.id === id);
	if (idx > -1) {
		store.items[idx] = withPending(record);
		persist();
	}

	return record;
}
