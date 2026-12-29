import { pb, onResync } from './pocketbase.svelte.js';
import { maybeFly } from './easteregg.svelte.js';
import { households } from './households.svelte.js';
import {
	readCache,
	writeCache,
	isNetworkError,
	network,
	reportNetworkOk,
	reportNetworkTrouble,
	timeoutSignal,
	LOAD_TIMEOUT_MS,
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
	pending: 0,
	// Wann die Liste zuletzt komplett vom Server kam (ISO), leer = nie.
	syncedAt: ''
});

// Bewusst *kein* $state: syncItems() laeuft in einem $effect, und jeder reaktive
// Lesezugriff dort macht den Effekt von dem abhaengig, was sein eigener
// Ladevorgang anschliessend schreibt -- Endlosschleife aus Request und Neustart.
// Haelt den Haushalt, dessen Liste in `store.items` steht (vom Server oder aus
// dem Offline-Stand); leer, solange dort keine steht.
let loadedFor = '';

// Meldung des letzten gescheiterten Ladens: nur die raeumt ein gegluecktes weg.
let loadError = null;
const NO_DATA = 'Keine Verbindung, und auf diesem Gerät ist noch kein Stand gespeichert.';

// --- Offline-Stand -----------------------------------------------------------

const itemsKey = (householdId) => `items.${householdId}`;
const syncedKey = (householdId) => `synced.${householdId}`;

/** Die Liste des aktuellen Haushalts fuer offline merken. Nie synchron aus einem $effect. */
function persist() {
	// Nach dem Abmelden nichts mehr zurueckschreiben, was logout() gerade geloescht
	// hat. Ein bloss abgelaufenes Token (offline, pocketbase.svelte.js) zaehlt nicht.
	if (loadedFor && pb.authStore.record) writeCache(itemsKey(loadedFor), $state.snapshot(store.items));
}

// Warteschlange: itemId -> Eintrag mit allem, was fuer diese Zeile noch nicht
// beim Server ist. Jede Aenderung am Zettel laeuft hier durch, auch online: erst
// gespeichert, dann gesendet -- so ueberlebt sie einen haengenden Request, waehrend
// dessen das Handy die App beendet. Ein Eintrag haelt *Zielzustaende*, keine
// Schritte; wer zweimal tippt, ueberschreibt sich, und doppelt Gesendetes kippt
// nichts zurueck.
//
//   user      wessen Aenderung (nur der sendet sie)
//   at        letzte Aenderung am Eintrag; zeigt, ob er waehrend des Sendens neu kam
//   create    { name, category, household, createdAt } -- neu, noch nicht beim Server
//   fields    { name?, note? } -- auf der Detailseite bearbeitet
//   done      Ziel des Hakens; `base` = Stand vor dem ersten ungesendeten Tipp,
//             `doneAt` = letzter Tipp
//   del       loeschen
const PENDING_KEY = 'pending';

// Nach so langer Zeit ist ein Haken eher ein Irrtum als eine Auskunft: der
// Artikel steht womoeglich laengst wieder auf dem Zettel. Gilt nur fuer den
// Haken -- ein offline angelegter Eintrag soll auch nach Tagen noch ankommen.
const DONE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Ausweichstelle, wenn der localStorage nicht schreibbar ist (voll, gesperrt):
// dann gilt die Warteschlange eben nur bis zum Neuladen.
let pendingFallback = null;

function readPending() {
	return pendingFallback ?? readCache(PENDING_KEY) ?? {};
}

const hasDone = (entry) => entry.done !== undefined;

/** Haken, der nicht (mehr) gesendet werden soll: hin und zurueck getippt oder zu alt. */
function doneStale(entry) {
	return entry.done === entry.base || Date.now() - entry.doneAt > DONE_MAX_AGE_MS;
}

/** Bleibt fuer diesen Eintrag etwas zu senden? */
function hasWork(entry) {
	return Boolean(entry.del || entry.create || entry.fields || (hasDone(entry) && !doneStale(entry)));
}

/** Eigene Aenderungen, die wirklich noch rausgehen; die anderer Accounts bleiben liegen. */
function countOwn(pending) {
	const me = pb.authStore.record?.id;
	return Object.values(pending).filter((e) => e.user === me && hasWork(e)).length;
}

function writePending(pending) {
	pendingFallback = writeCache(PENDING_KEY, pending) ? null : pending;
	store.pending = countOwn(pending);
}

/** Eintrag der eigenen Person aendern (der eines anderen Accounts wird ersetzt). */
function updateEntry(itemId, change) {
	const me = pb.authStore.record?.id;
	if (!me) return;
	const pending = readPending();
	const entry = pending[itemId]?.user === me ? pending[itemId] : { user: me };
	change(entry);
	entry.at = Date.now();
	pending[itemId] = entry;
	writePending(pending);
}

/** Teile eines Eintrags entfernen; ist danach nichts mehr uebrig, den ganzen. */
function stripPending(itemId, keys) {
	const pending = readPending();
	const entry = pending[itemId];
	if (!entry) return;
	for (const key of keys) delete entry[key];
	if (!hasWork(entry)) delete pending[itemId];
	writePending(pending);
}

/**
 * Nach einem geglueckten Senden: Eintrag weg -- es sei denn, er wurde waehrenddessen
 * geaendert. Dann ist das Anlegen erledigt, und der Server hat beim Haken jetzt
 * den gesendeten Stand als Basis (sonst hielte ein schnelles Hin und Zurueck den
 * neuen Tipp fuer "nichts geaendert", obwohl der erste schon beim Server ist).
 */
function settlePending(itemId, sentEntry, sentDone) {
	const pending = readPending();
	const entry = pending[itemId];
	if (!entry) return;
	if (entry.at === sentEntry.at) {
		delete pending[itemId];
	} else {
		delete entry.create;
		if (sentDone && hasDone(entry)) entry.base = sentEntry.done;
		if (!hasWork(entry)) delete pending[itemId];
	}
	writePending(pending);
}

/** Ausstehende eigene Aenderungen auf einen Record vom Server (oder aus dem Offline-Stand) legen. */
function withPending(record, pending = readPending()) {
	const entry = pending[record.id];
	const me = pb.authStore.record ?? null;
	if (!entry || entry.user !== me?.id) return record;
	if (entry.fields) Object.assign(record, entry.fields);
	if (hasDone(entry) && !doneStale(entry)) {
		record.done = entry.done;
		record.done_by = entry.done ? entry.user : '';
		record.expand = { ...(record.expand ?? {}), done_by: entry.done ? me : undefined };
	}
	return record;
}

/** PocketBase-Zeitstempel fuer jetzt ("2026-11-04 11:16:38.123Z"). */
function nowStamp() {
	return new Date().toISOString().replace('T', ' ');
}

/** Ein offline angelegter Eintrag als Record, solange der Server ihn nicht kennt. */
function localRecord(id, entry) {
	const me = pb.authStore.record ?? null;
	const { createdAt, ...data } = entry.create;
	return withPending(
		{
			id,
			collectionName: 'items',
			...data,
			note: '',
			done: false,
			done_by: '',
			added_by: entry.user,
			created: createdAt,
			updated: createdAt,
			expand: { added_by: me?.id === entry.user ? me : undefined }
		},
		{ [id]: entry }
	);
}

/** ID im Format von PocketBase (15 Zeichen a-z0-9) -- so steht sie schon offline fest. */
function newId() {
	const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
	const bytes = crypto.getRandomValues(new Uint8Array(15));
	return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

// Was sich beim Server geaendert hat, waehrend eine Liste noch geladen wurde
// (eigenes Senden oder ein Realtime-Event): deren Antwort kann aelter sein und
// haette sonst das letzte Wort -- ein gerade angelegter Eintrag fehlte, ein
// gerade geloeschter kaeme zurueck. id -> { seq, record }, record null = geloescht;
// syncItems() nimmt alles mit seq > Stand beim Start.
let sentSeq = 0;
const sent = new Map();

function noteSent(record) {
	sent.set(record.id, { seq: ++sentSeq, record });
}

function noteDeleted(id) {
	sent.set(id, { seq: ++sentSeq, record: null });
}

/**
 * Vor dem ersten Senden eines Anlegens vermerken (ohne `at` zu aendern): kommt
 * die Antwort nie an, kann der Eintrag trotzdem beim Server stehen. Loeschen
 * muss ihn dann dort loeschen, statt ihn nur zu vergessen.
 */
function markCreateTried(itemId) {
	const pending = readPending();
	if (!pending[itemId]?.create || pending[itemId].tried) return;
	pending[itemId].tried = true;
	writePending(pending);
}

// Laeuft gerade ein Senden, merkt sich ein weiterer Aufruf nur, dass danach
// nochmal gelesen werden muss -- so geht immer nur ein Request pro Zeile raus,
// in der Reihenfolge der Aenderungen.
let running = null;
let flushAgain = false;
let retryTimer = null;
let retryDelay = 5000;

// Ohne Netz haengt ein fetch bei "einem Balken" minutenlang; danach gilt der
// Request als gescheitert und wird spaeter wiederholt.
const SEND_TIMEOUT_MS = 15000;

/** Abbruch (eigener Timeout), Netz weg, 5xx, 429: spaeter nochmal. */
function transient(err) {
	const status = err?.status ?? 0;
	return isNetworkError(err) || err?.isAbort || status >= 500 || status === 429;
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
 * die naechste Aenderung). Das Promise endet erst, wenn auch ein waehrenddessen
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

/** Einen Eintrag senden; liefert den Record vom Server (null nach dem Loeschen). */
async function sendEntry(id, entry, me) {
	const options = { expand: EXPAND, requestKey: null, signal: timeoutSignal(SEND_TIMEOUT_MS) };
	const items = pb.collection('items');

	if (entry.del) {
		try {
			await items.delete(id, { requestKey: null, signal: options.signal });
		} catch (err) {
			// Schon weg (anderes Geraet, oder ein frueheres Senden kam doch an).
			if (err?.status !== 404) throw err;
		}
		return null;
	}

	const data = { ...(entry.fields ?? {}) };
	if (hasDone(entry) && !doneStale(entry)) {
		data.done = entry.done;
		data.done_by = entry.done ? me : '';
	}

	if (entry.create) {
		const { createdAt, ...create } = entry.create;
		try {
			return await items.create({ id, done: false, added_by: me, ...create, ...data }, options);
		} catch (err) {
			if (err?.status !== 400) throw err;
			// Kam ein frueheres Senden doch an (Antwort im Funkloch verloren), meldet
			// der Server die ID als vergeben. Dann ist nur noch der Rest zu senden.
			if (!err?.response?.data?.id) {
				// Sonst lehnt die Rule meist die Kategorie ab (inzwischen geloescht).
				// Dann lieber ohne Kategorie als gar nicht -- der Artikel waere sonst weg.
				if (!create.category) throw err;
				return await items.create(
					{ id, done: false, added_by: me, ...create, category: '', ...data },
					options
				);
			}
		}
	}
	return Object.keys(data).length ? items.update(id, data, options) : items.getOne(id, options);
}

/** Abgelehnte Aenderung: den Stand vom Server zurueckholen, sonst zeigt die Zeile Falsches. */
async function restoreFromServer(id, entry) {
	try {
		const fresh = await pb.collection('items').getOne(id, { expand: EXPAND, requestKey: null });
		if (readPending()[id]) return;
		const idx = store.items.findIndex((i) => i.id === id);
		if (idx > -1) store.items[idx] = fresh;
		else if (fresh.household === loadedFor) store.items.push(fresh);
	} catch (err) {
		const idx = store.items.findIndex((i) => i.id === id);
		if (err?.status === 404) {
			// Gibt es beim Server nicht (mehr) -- auch ein abgelehntes Anlegen.
			if (idx > -1) store.items.splice(idx, 1);
			return;
		}
		// Wenigstens den Haken auf den Stand vor dem Tippen zurueck; den Rest
		// bringt das naechste Laden.
		const row = store.items[idx];
		if (row && !readPending()[id] && hasDone(entry) && row.done !== entry.base) {
			row.done = entry.base;
			if (!entry.base) {
				row.done_by = '';
				row.expand = { ...(row.expand ?? {}), done_by: undefined };
			}
		}
	}
}

async function flushOnce() {
	const me = pb.authStore.record?.id;
	// Abgelaufenes Token: erst nach dem naechsten Login senden. Sicher offline:
	// gar nicht erst versuchen, das `online`-Event stoesst es wieder an.
	if (!me || !pb.authStore.isValid || !navigator.onLine) return;
	const queue = readPending();
	if (!Object.values(queue).some((e) => e.user === me)) return;
	let retry = false;
	try {
		for (const [id, entry] of Object.entries(queue)) {
			// Inzwischen geaendert oder schon gesendet? Dann gilt der neuere Stand.
			if (readPending()[id]?.at !== entry.at) continue;
			// Von einem anderen Account am selben Geraet: liegen lassen, bis der sich
			// wieder anmeldet. Abmelden raeumt sie ab (logout()).
			if (entry.user !== me) continue;
			// Nur hin und zurueck getippt, oder der Haken ist zu alt: nicht senden,
			// sonst ueberschriebe das, was andere inzwischen gesetzt haben.
			if (!hasWork(entry)) {
				stripPending(id, ['done', 'base', 'doneAt']);
				continue;
			}
			try {
				const sentDone = hasDone(entry) && !doneStale(entry);
				if (entry.create && !entry.del) markCreateTried(id);
				const record = await sendEntry(id, entry, me);
				reportNetworkOk();
				settlePending(id, entry, sentDone);
				if (!record) {
					noteDeleted(id);
					continue;
				}
				noteSent(record);
				// Nur uebernehmen, wenn nicht schon wieder geaendert wurde.
				if (!readPending()[id]) {
					const idx = store.items.findIndex((i) => i.id === id);
					if (idx > -1) store.items[idx] = record;
				}
			} catch (err) {
				if (transient(err)) {
					reportNetworkTrouble();
					retry = true;
					break;
				}
				// Token abgelaufen: nach dem neuen Login geht es weiter, nicht verwerfen.
				if (err?.status === 401) break;
				dropPending(id, entry.at);
				if (err?.status === 404) {
					// Inzwischen geloescht ("Aufraeumen" auf einem anderen Geraet).
					const idx = store.items.findIndex((i) => i.id === id);
					if (idx > -1) store.items.splice(idx, 1);
					continue;
				}
				store.error = err?.message ?? 'Speichern fehlgeschlagen';
				await restoreFromServer(id, entry);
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

/** Eintrag entfernen; mit `at` nur, wenn er seitdem nicht neu gesetzt wurde. */
function dropPending(itemId, at) {
	const pending = readPending();
	if (!pending[itemId] || (at !== undefined && pending[itemId].at !== at)) return;
	delete pending[itemId];
	writePending(pending);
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

/** Eigene Aenderungen, die noch nicht beim Server sind -- frisch gelesen, nicht aus `store`. */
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

	// Nur beim ersten Laden "Lade …" zeigen: beim Zurueckkehren von einer anderen
	// Seite stehen die Eintraege noch da und wuerden sonst kurz nach unten springen.
	// Nach einem Wechsel des Haushalts gehoeren sie aber nicht mehr hierher.
	if (loadedFor !== householdId) {
		const cached = readCache(itemsKey(householdId));
		store.items = Array.isArray(cached) ? cached.map((r) => withPending(r, pending)) : [];
		loadedFor = Array.isArray(cached) ? householdId : '';
		store.syncedAt = (loadedFor && readCache(syncedKey(householdId))) || '';
	}
	store.loading = loadedFor !== householdId;

	// Abgelaufenes Token, offline weiter nutzbar (pocketbase.svelte.js): nur den
	// Offline-Stand zeigen. Der Server nimmt ein abgelaufenes Token als Gast und
	// liefert eine leere Liste -- die ueberschriebe sonst den Offline-Stand.
	if (!pb.authStore.isValid) {
		store.loading = false;
		if (loadedFor !== householdId) store.error = NO_DATA;
		return () => {};
	}

	const filter = pb.filter('household = {:h}', { h: householdId });

	// Es koennen mehrere Laden gleichzeitig laufen (Abgleich, waehrend das erste
	// noch haengt); eine Antwort, die eine neuere ueberholt hat, faellt weg.
	let started = 0;
	let applied = 0;

	// Laeuft auch synchron aus dem $effect: vor dem ersten `then` nichts Reaktives
	// lesen. Liefert, ob der Stand jetzt vom Server ist.
	const load = () => {
		// Inzwischen abgelaufen: als Gast kaeme eine leere Liste (siehe oben).
		if (!pb.authStore.isValid) return Promise.resolve(false);
		const run = ++started;
		const sentBefore = sentSeq;
		return pb
			.collection('items')
			.getFullList({
				sort: 'created',
				expand: EXPAND,
				filter,
				requestKey: null,
				signal: timeoutSignal(LOAD_TIMEOUT_MS)
			})
			.then((loaded) => {
				if (cancelled) return false;
				if (run < applied) return true;
				applied = run;
				reportNetworkOk();
				// Was sich waehrend des Ladens geaendert hat, ist neuer als diese Antwort:
				// geaendert ersetzt, geloescht faellt raus, neu angelegt kommt dazu.
				const fresh = (id) => {
					const s = sent.get(id);
					return s && s.seq > sentBefore ? s : null;
				};
				const records = loaded
					.filter((r) => fresh(r.id)?.record !== null)
					.map((r) => fresh(r.id)?.record ?? r);
				for (const [id, s] of sent) {
					if (s.seq <= sentBefore || !s.record || s.record.household !== householdId) continue;
					if (!records.some((r) => r.id === id)) records.push(s.record);
				}
				// Ausstehendes gegen den Server abgleichen. Kennt er einen offline
				// angelegten Eintrag schon, ist das Anlegen erledigt. Beim Haken wird
				// verworfen, was der Server schon so hat, ein Hin-und-zurueck-Tippen
				// (Ziel = Ausgangsstand) und was aelter als einen Tag ist: das soll eine
				// Aenderung anderer nicht ueberschreiben. Sonst gewinnt die eigene
				// Aenderung -- wer im Laden abhakt, weiss es am besten. Bewusst kein
				// Vergleich mit `updated`: das aendert sich auch bei Name oder Notiz.
				const queue = readPending();
				for (const r of records) {
					const entry = queue[r.id];
					if (!entry) continue;
					if (entry.create) stripPending(r.id, ['create']);
					// Nicht waehrend eines Sendens: ein haengender aelterer Tipp kann noch
					// ankommen, und der neuere waere dann schon gestrichen.
					if (hasDone(entry) && !running && (entry.done === r.done || doneStale(entry))) {
						stripPending(r.id, ['done', 'base', 'doneAt']);
					}
				}
				const me = pb.authStore.record?.id;
				const left = readPending();
				const own = (id) => left[id]?.user === me;
				const list = records.filter((r) => !(own(r.id) && left[r.id].del)).map((r) => withPending(r, left));
				// Offline Angelegtes, das der Server noch nicht kennt, bleibt stehen.
				for (const [id, entry] of Object.entries(left)) {
					if (!own(id) || !entry.create || entry.del || entry.create.household !== householdId) continue;
					if (!list.some((r) => r.id === id)) list.push(localRecord(id, entry));
				}
				store.items = list;
				store.loading = false;
				loadedFor = householdId;
				store.syncedAt = new Date().toISOString();
				if (loadError && store.error === loadError) store.error = null;
				loadError = null;
				persist();
				writeCache(syncedKey(householdId), store.syncedAt);
				flushPending();
				return true;
			})
			.catch((err) => {
				if (cancelled) return false;
				// Eine neuere Antwort ist schon da: dieses Scheitern sagt nichts mehr.
				if (run < applied) return true;
				if (isNetworkError(err) || err?.isAbort) {
					reportNetworkTrouble();
					// Mit Offline-Stand steht die Liste schon da; den Hinweis zeigt die Seite.
					if (loadedFor !== householdId) store.error = loadError = NO_DATA;
				} else {
					store.error = loadError = err?.message ?? 'Laden fehlgeschlagen';
				}
				store.loading = false;
				return false;
			});
	};

	load();
	const offResync = onResync(() => {
		flushPending();
		return load();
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
				const entry = readPending()[e.record.id];
				const mine = entry?.user === pb.authStore.record?.id;

				// Fuer ein Laden, das gerade laeuft und aelter sein kann als dieses Event.
				if (e.action === 'delete') noteDeleted(e.record.id);
				else noteSent(e.record);

				if (e.action === 'delete') {
					if (idx > -1) items.splice(idx, 1);
					dropPending(e.record.id);
				} else if (mine && entry.del) {
					// Hier schon geloescht, das Loeschen ist nur noch nicht gesendet.
				} else {
					// Noch nicht gesendete eigene Aenderungen bleiben sichtbar.
					const record = withPending(e.record);
					// idx > -1 bei `create` heisst: lokal schon eingefuegt.
					if (idx > -1) items[idx] = record;
					else items.push(record);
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
		offResync();
		pb.collection('items').unsubscribe('*').catch(() => {});
	};
}

// --- Aenderungen ---------------------------------------------------------------
// Alle optimistisch: erst lokal und in die Warteschlange, dann senden
// (flushPending). Lehnt der Server ab, holt flushPending() den Stand zurueck und
// meldet den Fehler in `store.error`; ohne Netz wartet die Aenderung.

/** `category` ist die ID einer Kategorie des aktiven Haushalts; leer = ohne. */
export async function addItem(name, category = '') {
	const trimmed = name.trim();
	const me = pb.authStore.record ?? null;
	if (!trimmed || !me || !households.activeId) return;

	const id = newId();
	updateEntry(id, (entry) => {
		entry.create = {
			name: trimmed,
			category: category || '',
			household: households.activeId,
			createdAt: nowStamp()
		};
	});
	const entry = readPending()[id];
	if (entry && !store.items.some((i) => i.id === id)) store.items.push(localRecord(id, entry));
	persist();
	flushPending();

	// Osterei: nur beim Anlegenden, nicht ueber die Realtime-Subscription -- sonst
	// wuerfelt jedes Geraet fuer denselben Eintrag noch einmal mit.
	maybeFly();
}

export function toggleItem(item) {
	const me = pb.authStore.record ?? null;
	if (!me) return;
	const done = !item.done;

	updateEntry(item.id, (entry) => {
		if (!hasDone(entry)) entry.base = item.done;
		entry.done = done;
		entry.doneAt = Date.now();
	});
	// Der eigene User steht schon im authStore, also kann der Name sofort stehen.
	item.done = done;
	item.done_by = done ? me.id : '';
	item.expand = { ...(item.expand ?? {}), done_by: done ? me : undefined };
	persist();
	flushPending();
}

export function deleteItem(item) {
	const pending = readPending();
	const entry = pending[item.id];
	if (entry?.create && !entry.tried && entry.user === pb.authStore.record?.id) {
		// Nie gesendet, also nie beim Server angekommen: einfach vergessen.
		delete pending[item.id];
		writePending(pending);
	} else {
		updateEntry(item.id, (e) => {
			for (const key of Object.keys(e)) if (key !== 'user') delete e[key];
			e.del = true;
		});
	}
	const idx = store.items.findIndex((i) => i.id === item.id);
	if (idx > -1) store.items.splice(idx, 1);
	persist();
	flushPending();
}

export function clearDone() {
	for (const item of store.items.filter((i) => i.done)) deleteItem(item);
}

/** Maximale Laenge von `note` -- muss mit Migration 1756000006 uebereinstimmen. */
export const NOTE_MAX = 2000;

/** Eintrag aus dem, was das Geraet schon hat: Liste im Speicher oder Offline-Stand. */
function findLocal(id) {
	const inStore = store.items.find((i) => i.id === id);
	if (inStore) return withPending($state.snapshot(inStore));
	const cached = readCache(itemsKey(households.activeId));
	const record = Array.isArray(cached) ? cached.find((i) => i.id === id) : null;
	if (record) return withPending(record);
	const entry = readPending()[id];
	return entry?.create && !entry.del ? localRecord(id, entry) : null;
}

/**
 * Ein einzelnes Item fuer die Detailseite. Die kann nicht nur aus `store` lesen:
 * wird sie direkt geladen (Reload, Lesezeichen), lief syncItems() nie. Ohne Netz,
 * und fuer offline Angelegtes, das der Server noch nicht kennt, kommt es vom Geraet.
 */
export async function loadItem(id) {
	const entry = readPending()[id];
	const unreachable = !navigator.onLine || !network.reachable || !pb.authStore.isValid;
	if (entry?.create || unreachable) {
		const local = findLocal(id);
		if (local) return local;
	}
	try {
		const record = await pb
			.collection('items')
			.getOne(id, { expand: EXPAND, signal: timeoutSignal(SEND_TIMEOUT_MS) });
		return withPending(record);
	} catch (err) {
		if (!transient(err)) throw err;
		const local = findLocal(id);
		if (local) return local;
		throw new Error(OFFLINE_MESSAGE);
	}
}

/**
 * Titel und Beschreibung speichern. Aktualisiert die Liste gleich mit, damit sie
 * beim Zurueckgehen nicht erst auf das Realtime-Event warten muss -- beim
 * Verlassen der Listenseite ist die Subscription abgemeldet.
 */
export function saveItemDetails(id, { name, note }) {
	const fields = { name: name.trim(), note: note.trim() };
	updateEntry(id, (entry) => {
		entry.fields = { ...(entry.fields ?? {}), ...fields };
	});
	const row = store.items.find((i) => i.id === id);
	if (row) Object.assign(row, fields);
	persist();
	flushPending();
}
