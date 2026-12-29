import { pb } from './pocketbase.svelte.js';
import {
	readCache,
	writeCache,
	isNetworkError,
	reportNetworkOk,
	reportNetworkTrouble,
	timeoutSignal,
	LOAD_TIMEOUT_MS
} from './offline.svelte.js';

// Haushalte des angemeldeten Nutzers (Migration 1789304400). Welche es gibt und
// wer wo Mitglied ist, pflegt der Superuser im Admin-UI -- einen Gast
// koennen Haupt-Mitglieder aber auch selbst eintragen (`inviteGuest`). Sonst wird hier gelesen und der
// *aktive* Haushalt gewaehlt, auf den sich Liste, Ausgaben, Wuensche und der
// Standort des Autos beziehen.

export const households = $state({
	// { id, name, carName, role: 'haupt' | 'gast', until } -- nur laufende
	// Mitgliedschaften, Haupthaushalt zuerst.
	list: [],
	activeId: '',
	loading: true,
	error: null
});

/** Laeuft die Mitgliedschaft noch? Leeres `until` heisst: unbefristet. */
export function isActiveMembership(membership) {
	if (!membership?.until) return true;
	const end = new Date(String(membership.until).replace(' ', 'T'));
	return Number.isNaN(end.getTime()) || end.getTime() > Date.now();
}

/** Der aktive Haushalt als Eintrag aus `households.list`; null, wenn keiner. */
export function activeHousehold() {
	return households.list.find((h) => h.id === households.activeId) ?? null;
}

/**
 * Wie der aktive Haushalt sein Auto nennt (Migration 1789390800). Das Feld ist
 * Pflicht; "Auto" greift nur, solange noch kein Haushalt geladen ist.
 */
export function carName() {
	return activeHousehold()?.carName || 'Auto';
}

/** Maximale Laenge von `car_name` -- muss mit Migration 1789390800 uebereinstimmen. */
export const CAR_NAME_MAX = 40;

/**
 * Den Namen des Autos aendern; darf nur ein Haupt-Mitglied (Migration
 * 1789477200). Lokal gleich mitgesetzt, das Realtime-Event laedt ohnehin neu.
 */
export async function setCarName(householdId, name) {
	const record = await pb.collection('households').update(householdId, { car_name: name.trim() });
	const entry = households.list.find((h) => h.id === householdId);
	if (entry) entry.carName = record.car_name;
}

/** Genitiv eines Namens: "Gundulas", aber "Max'" -- fuer "…s Standort". */
export function genitive(name) {
	return /[sßxz]$/i.test(name) ? `${name}'` : `${name}s`;
}

// Pro Account gemerkt: auf einem geteilten Geraet soll der naechste nicht im
// Haushalt des vorigen landen.
const storageKey = (userId) => `einkauf.household.${userId}`;
// Die Liste selbst als Offline-Stand (offline.svelte.js), ebenfalls pro Account.
const cacheKey = (userId) => `households.${userId}`;

function remembered(userId) {
	try {
		return localStorage.getItem(storageKey(userId)) ?? '';
	} catch {
		return '';
	}
}

let currentUser = '';

/** Wechselt den aktiven Haushalt. Die Seiten laden dann selbst neu. */
export function setActiveHousehold(id) {
	if (!households.list.some((h) => h.id === id)) return;
	households.activeId = id;
	try {
		localStorage.setItem(storageKey(currentUser), id);
	} catch {
		// Ohne Speicher gilt die Wahl eben nur bis zum Neuladen.
	}
}

/**
 * Laedt die eigenen Mitgliedschaften und haelt sie per Realtime aktuell --
 * ordnet der Superuser jemanden zu, erscheint der Haushalt ohne Neuladen.
 * Aufruf aus einem $effect heraus; der Rueckgabewert ist das Teardown.
 */
export function syncHouseholds(userId) {
	let cancelled = false;
	// Kein $state: nur Steuerung, siehe CLAUDE.md zu $effect-Schleifen.
	let expiryTimer = null;
	currentUser = userId;
	households.error = null;

	// Offline-Stand: ohne Haushalt zeigte der Zettel offline gar nichts. Nur
	// `remembered()`, nicht `households.activeId` lesen -- das hier laeuft in
	// einem $effect, der sonst an der eigenen Auswahl hinge.
	const cached = readCache(cacheKey(userId));
	const cachedList = Array.isArray(cached) ? cached.filter(isActiveMembership) : [];
	if (cachedList.length) {
		const wanted = remembered(userId);
		households.list = cachedList;
		households.activeId = cachedList.some((h) => h.id === wanted) ? wanted : cachedList[0].id;
		households.loading = false;
	} else {
		households.loading = true;
	}

	// Abgelaufenes Token, offline weiter nutzbar (pocketbase.svelte.js): nur der
	// Offline-Stand -- als Gast lieferte der Server eine leere Liste.
	if (!pb.authStore.isValid) {
		households.loading = false;
		if (!cachedList.length) households.error = 'Die Haushalte konnten nicht geladen werden.';
		return () => {
			households.list = [];
			households.activeId = '';
			households.loading = true;
		};
	}

	const load = () =>
		pb
			.collection('memberships')
			.getFullList({ filter: pb.filter('user = {:u}', { u: userId }), expand: 'household' })
			.then((records) => {
				if (cancelled) return;
				const list = records
					.filter((m) => m.expand?.household && isActiveMembership(m))
					.map((m) => ({
						id: m.household,
						name: m.expand.household.name,
						carName: m.expand.household.car_name,
						role: m.role,
						until: m.until
					}))
					.sort(
						(a, b) =>
							(a.role === 'haupt' ? 0 : 1) - (b.role === 'haupt' ? 0 : 1) ||
							a.name.localeCompare(b.name, 'de')
					);
				reportNetworkOk();
				households.list = list;
				writeCache(cacheKey(userId), list);

				const wanted = households.activeId || remembered(userId);
				households.activeId = list.some((h) => h.id === wanted) ? wanted : (list[0]?.id ?? '');
				households.loading = false;

				// Eine Gastmitgliedschaft kann ablaufen, waehrend die App offen ist.
				// Die Rules sperren dann ohnehin; hier verschwindet der Haushalt nur
				// auch aus der Auswahl, statt Fehler zu produzieren.
				clearTimeout(expiryTimer);
				const next = Math.min(
					...list
						.filter((h) => h.until)
						.map((h) => new Date(String(h.until).replace(' ', 'T')).getTime() - Date.now())
				);
				// setTimeout vertraegt hoechstens ~24,8 Tage.
				if (Number.isFinite(next) && next < 2 ** 31 - 1) {
					expiryTimer = setTimeout(load, Math.max(next, 0) + 1000);
				}
			})
			.catch((err) => {
				if (cancelled) return;
				if (isNetworkError(err)) reportNetworkTrouble();
				// Offline mit gespeichertem Stand: der steht schon da.
				if (!(isNetworkError(err) && households.list.length)) {
					households.error = 'Die Haushalte konnten nicht geladen werden.';
				}
				households.loading = false;
			});

	load();

	// Nur die eigenen Zeilen -- die ListRule liefert auch die der Mitbewohner.
	// Bei jeder Aenderung neu laden statt zu flicken: der Name des Haushalts
	// kommt aus dem expand, und die Sortierung haengt an der Rolle.
	// Offline scheitert der Verbindungsaufbau; neu angemeldet wird ueber
	// `network.reconnects` (+layout.svelte).
	pb.collection('memberships')
		.subscribe('*', () => load(), {
			filter: pb.filter('user = {:u}', { u: userId })
		})
		.catch(reportNetworkTrouble);
	// Und die Haushalte selbst: benennt der Superuser einen (oder sein Auto) um,
	// soll das ohne Neuladen dastehen. Die ListRule liefert nur die eigenen.
	pb.collection('households')
		.subscribe('*', () => load())
		.catch(reportNetworkTrouble);

	return () => {
		cancelled = true;
		clearTimeout(expiryTimer);
		pb.collection('memberships').unsubscribe('*').catch(() => {});
		pb.collection('households').unsubscribe('*').catch(() => {});
		households.list = [];
		households.activeId = '';
		households.loading = true;
	};
}

/**
 * Accounts, die sich als Gast einladen lassen: Name enthaelt `query` oder
 * E-Mail ist genau `query`; wer schon laufend dabei ist, fehlt. Darf nur ein
 * Haupt-Mitglied (pb_hooks/households-lib.js). Liefert nur id, Name, Foto.
 */
export async function searchGuestCandidates(householdId, query) {
	const q = query.trim();
	if (!householdId || !q) return [];
	return pb.send(`/api/households/${encodeURIComponent(householdId)}/guests/search`, {
		query: { q },
		requestKey: 'guest-search'
	});
}

/**
 * Traegt `userId` als Gast ein. `untilDate` ist der Wert eines
 * `<input type="date">` oder leer; gemeint ist: bis einschliesslich dieses
 * Tages, also bis 23:59:59 Ortszeit. Liefert `{ user, membership }` im Format
 * von `listMembers()`.
 */
export async function inviteGuest(householdId, userId, untilDate) {
	const until = endOfDay(untilDate);
	const { user, membership } = await pb.send(
		`/api/households/${encodeURIComponent(householdId)}/guests`,
		{ method: 'POST', body: { user: userId, until }, requestKey: null }
	);
	return { ...user, membership };
}

/** "YYYY-MM-DD" -> ISO-Zeitpunkt 23:59:59 Ortszeit; leer bleibt leer. */
function endOfDay(date) {
	return date ? new Date(`${date}T23:59:59`).toISOString() : '';
}

/** `until` einer Mitgliedschaft als "YYYY-MM-DD" in Ortszeit, fuer `<input type="date">`. */
export function untilAsDate(until) {
	if (!until) return '';
	const d = new Date(String(until).replace(' ', 'T'));
	if (Number.isNaN(d.getTime())) return '';
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Neues Enddatum fuer einen laufenden Gast (leer = unbefristet), wie bei
 * `inviteGuest` bis einschliesslich dieses Tages. Liefert die `membership`.
 */
export async function updateGuest(householdId, userId, untilDate) {
	return pb.send(
		`/api/households/${encodeURIComponent(householdId)}/guests/${encodeURIComponent(userId)}`,
		{ method: 'PATCH', body: { until: endOfDay(untilDate) }, requestKey: null }
	);
}

/** Gast austragen: seine Mitgliedschaft laeuft sofort ab. */
export async function removeGuest(householdId, userId) {
	await pb.send(
		`/api/households/${encodeURIComponent(householdId)}/guests/${encodeURIComponent(userId)}`,
		{ method: 'DELETE', requestKey: null }
	);
}

/**
 * Alle Mitglieder eines Haushalts als User-Records, jeweils mit `membership`
 * ({ role, until, active }). Auch abgelaufene Gaeste: in alten Ausgaben soll
 * ihr Name stehen. Wer *jetzt* dazugehoert, sagt `membership.active`.
 */
export async function listMembers(householdId) {
	const rows = await pb.collection('memberships').getFullList({
		filter: pb.filter('household = {:h}', { h: householdId }),
		expand: 'user',
		requestKey: null,
		signal: timeoutSignal(LOAD_TIMEOUT_MS)
	});
	const members = rows
		.filter((m) => m.expand?.user)
		.map((m) => ({
			...m.expand.user,
			membership: { role: m.role, until: m.until, active: isActiveMembership(m) }
		}));
	// Als Gast (abgelaufenes Token) kommt eine leere Liste -- die nicht merken.
	if (members.length) writeCache(membersKey(householdId), members);
	return members;
}

const membersKey = (householdId) => `members.${householdId}`;

/** Die zuletzt geladenen Mitglieder vom Geraet, wie `listMembers()`; [] wenn keine da sind. */
export function cachedMembers(householdId) {
	const cached = readCache(membersKey(householdId));
	if (!Array.isArray(cached)) return [];
	return cached.map((u) => ({
		...u,
		membership: { ...u.membership, active: isActiveMembership(u.membership) }
	}));
}
