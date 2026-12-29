import { pb, onResync } from './pocketbase.svelte.js';
import { households } from './households.svelte.js';
import {
	readCache,
	writeCache,
	network,
	isTransient,
	OFFLINE_MESSAGE,
	reportNetworkOk,
	reportNetworkTrouble,
	timeoutSignal,
	LOAD_TIMEOUT_MS
} from './offline.svelte.js';

// Gemeinsame Ausgaben. Collection aus Migration 1788958800.
const COLLECTION = 'expenses';

// Ohne expand stehen in den Relations nur Record-IDs statt Namen.
const EXPAND = 'paid_by,shared_with,created_by';

/** Maximale Laenge der Bezeichnung -- muss mit der Migration uebereinstimmen. */
export const TITLE_MAX = 120;

/**
 * Obergrenze fuer den *Betrag* eines Eintrags (10.000 €), ebenfalls in der
 * Migration. Nicht als Schutz vor Missbrauch gedacht, sondern gegen die
 * verrutschte Kommastelle: ein Tippfehler verschiebt sonst still alle Salden.
 *
 * Gilt in beide Richtungen: erlaubt ist -10.000 € … -0,01 € und
 * 0,01 € … 10.000 €. Ein negativer Betrag ist eine Erstattung -- der Zahler
 * hat Geld *bekommen* und gibt es an die Teilnehmer ab. Genau 0 ist keins von
 * beidem und bleibt gesperrt (Migration 1789218000).
 */
export const AMOUNT_MAX_CENTS = 1000000;

/** Hoechstzahl der Teilnehmer -- muss mit `maxSelect` in der Migration uebereinstimmen. */
export const MEMBERS_MAX = 50;

export const expenses = $state({
	items: [],
	loading: true,
	error: null,
	// Wann die Liste zuletzt komplett vom Server kam (ISO), leer = nie.
	syncedAt: '',
	// Kam die Liste seit dem Oeffnen vom Server (sonst: Offline-Stand)?
	fresh: false,
	// Eigene Eintraege (auch anderer Haushalte), die noch nicht beim Server sind.
	pending: 0
});

// Bewusst *kein* $state: syncExpenses() laeuft in einem $effect, und ein
// reaktiver Lesezugriff dort haengt den Effekt an das, was sein eigener
// Ladevorgang anschliessend schreibt -- Endlosschleife (CLAUDE.md).
// Haelt den Haushalt, dessen Ausgaben zuletzt geladen wurden.
let loadedFor = '';

const LOAD_ERROR = 'Die Ausgaben konnten nicht geladen werden.';

// Zaehlt jede Aenderung an der Liste. Kam waehrend eines Ladens eine dazu, kann
// dessen Antwort aelter sein -- ein gerade eingetragener Betrag fehlte dann in den
// Salden. Sie wird verworfen und neu geladen.
let changes = 0;
// Hier geloescht, beim Server vielleicht noch nicht: nicht wieder einblenden.
const deleting = new Set();

// --- Offline-Stand und Warteschlange ------------------------------------------
// Ohne Netz geht das *Eintragen*. Loeschen und Begleichen brauchen den Server:
// beide haengen am aktuellen Stand, und ein Ausgleich auf veraltete Salden zahlte
// womoeglich eine Schuld, die laengst beglichen ist.

const itemsKey = (householdId) => `expenses.${householdId}`;
const syncedKey = (householdId) => `expenses-synced.${householdId}`;

// Ohne expand (die Namen kommen aus den Bewohnern): der localStorage ist klein und
// gehoert auch dem Zettel.
const CACHED_FIELDS = [
	'id',
	'title',
	'amount_cents',
	'paid_by',
	'shared_with',
	'created_by',
	'household',
	'created'
];

/** Liste fuer offline merken. Nie synchron aus einem $effect: liest `expenses.items`. */
function persist() {
	if (!loadedFor || !pb.authStore.record) return;
	const rows = $state
		.snapshot(expenses.items)
		.filter((r) => !r.unsent && r.household === loadedFor)
		.map(toCached);
	writeCache(itemsKey(loadedFor), rows);
}

const toCached = (r) => Object.fromEntries(CACHED_FIELDS.map((key) => [key, r[key]]));

/**
 * Gerade Gesendetes in den Offline-Stand *seines* Haushalts, auch wenn der nicht
 * geladen ist (gesendet wird app-weit). Sonst fehlte es beim naechsten Oeffnen ohne
 * Netz, und jemand truege es ein zweites Mal ein.
 */
function cacheSent(record) {
	const cached = readCache(itemsKey(record.household));
	if (!Array.isArray(cached) || cached.some((r) => r.id === record.id)) return;
	writeCache(itemsKey(record.household), [toCached(record), ...cached]);
}

// Expense-ID -> { user, data, createdAt, tried, error, del }
//   data    der Record, wie er angelegt wird (samt household und created_by)
//   tried   schon einmal gesendet: er kann beim Server stehen, auch ohne Antwort
//   error   vom Server abgelehnt; bleibt liegen, bis man ihn loescht
//   del     inzwischen geloescht, aber `tried` -- also auch beim Server loeschen
const PENDING_KEY = 'expenses-pending';

const readPending = () => readCache(PENDING_KEY) ?? {};

/** Eigene Eintraege, die noch nicht beim Server sind -- frisch gelesen. */
export function pendingExpenses() {
	const me = pb.authStore.record?.id;
	return Object.values(readPending()).filter((entry) => entry.user === me).length;
}

/** false, wenn sich nichts speichern laesst. */
function writePending(pending) {
	const ok = writeCache(PENDING_KEY, pending);
	expenses.pending = pendingExpenses();
	return ok;
}

function updatePending(id, change) {
	const pending = readPending();
	if (!pending[id]) return;
	Object.assign(pending[id], change);
	writePending(pending);
}

function dropPending(id) {
	const pending = readPending();
	if (!pending[id]) return;
	delete pending[id];
	writePending(pending);
}

/** Ein wartender Eintrag als Zeile der Liste. */
function localRecord(id, entry) {
	return { id, ...entry.data, created: entry.createdAt, unsent: true, sendError: entry.error ?? '' };
}

/** Records vom Server (oder aus dem Offline-Stand) plus die eigenen, die noch warten. */
function withPending(records, householdId) {
	const pending = readPending();
	const me = pb.authStore.record?.id;
	const mine = Object.entries(pending).filter(
		([, entry]) => entry.user === me && entry.data.household === householdId
	);
	const known = new Set(records.map((r) => r.id));
	const waiting = mine
		.filter(([id, entry]) => !entry.del && !known.has(id))
		.map(([id, entry]) => localRecord(id, entry))
		.sort((a, b) => b.created.localeCompare(a.created));
	const hidden = new Set(mine.filter(([, entry]) => entry.del).map(([id]) => id));
	return [...waiting, ...records.filter((r) => !hidden.has(r.id))];
}

/** Zeile ersetzen oder oben einfuegen -- nur, wenn sie zur angezeigten Liste gehoert. */
function putRow(record) {
	// Nach einem Wechsel des Haushalts gehoert sie nicht in dessen Liste und Salden.
	if (record.household !== households.activeId) return;
	const idx = expenses.items.findIndex((x) => x.id === record.id);
	if (idx > -1) expenses.items[idx] = record;
	else expenses.items.unshift(record);
}

const SEND_TIMEOUT_MS = 15000;

/**
 * Beim Server anlegen. Ging frueher nur die *Antwort* verloren, liegt der Eintrag
 * schon dort und der zweite Versuch scheitert an der eindeutigen ID -- das ist
 * kein Fehlschlag, dann wird der vorhandene geholt.
 */
async function sendExpense(id, data) {
	const options = () => ({
		expand: EXPAND,
		requestKey: null,
		signal: timeoutSignal(SEND_TIMEOUT_MS)
	});
	try {
		return await pb.collection(COLLECTION).create({ id, ...data }, options());
	} catch (err) {
		if (!isDuplicateId(err)) throw err;
		return await pb.collection(COLLECTION).getOne(id, options());
	}
}

/** In die Warteschlange, sofort sichtbar; wirft, wenn das Geraet nichts speichern kann. */
function enqueue(id, data, tried) {
	const pending = readPending();
	pending[id] = {
		user: pb.authStore.record.id,
		data,
		createdAt: new Date().toISOString().replace('T', ' '),
		tried
	};
	if (!writePending(pending)) {
		throw userError('Keine Verbindung, und auf diesem Gerät lässt sich nichts zwischenspeichern.');
	}
	const record = localRecord(id, pending[id]);
	putRow(record);
	changes++;
	return record;
}

let running = null;
let retryTimer = null;
let retryDelay = 5000;

/** Wartende Eintraege senden. Laeuft es schon, kommt dasselbe Promise zurueck. */
export function flushExpenses() {
	running ??= flushOnce().finally(() => (running = null));
	return running;
}

function scheduleRetry() {
	clearTimeout(retryTimer);
	// Offline meldet sich das `online`-Event von selbst.
	if (!navigator.onLine) return;
	retryTimer = setTimeout(flushExpenses, retryDelay);
	retryDelay = Math.min(retryDelay * 2, 60000);
}

async function flushOnce() {
	const me = pb.authStore.record?.id;
	// Jede ID hoechstens einmal je Durchlauf, auch wenn sie abgelehnt liegen bleibt.
	const done = new Set();
	while (me && pb.authStore.record?.id === me && pb.authStore.isValid && navigator.onLine) {
		// Jedes Mal neu lesen: waehrend des Sendens kann etwas dazukommen.
		const next = Object.entries(readPending()).find(
			([id, entry]) => entry.user === me && !done.has(id)
		);
		if (!next) break;
		const [id, entry] = next;
		try {
			if (entry.del) {
				await deleteOnServer(id);
				reportNetworkOk();
				changes++;
				dropPending(id);
				continue;
			}
			updatePending(id, { tried: true });
			const record = await sendExpense(id, entry.data);
			reportNetworkOk();
			changes++;
			const now = readPending()[id];
			// Waehrend des Sendens geloescht: die naechste Runde loescht ihn beim Server.
			if (now?.del) continue;
			// Weg ist er nur, wenn ihn jemand anders geloescht oder man sich abgemeldet hat.
			if (now) {
				cacheSent(record);
				dropPending(id);
				putRow(record);
				persist();
			}
			done.add(id);
		} catch (err) {
			if (isTransient(err)) {
				reportNetworkTrouble();
				scheduleRetry();
				return;
			}
			// Token abgelaufen: nach dem neuen Login geht es weiter.
			if (err?.status === 401) return;
			done.add(id);
			// Abgelehnt. Nie still verwerfen: es geht um Geld, das jemand ausgelegt hat.
			const error = rejection(err);
			updatePending(id, { error });
			const row = expenses.items.find((x) => x.id === id && x.unsent);
			if (row) row.sendError = error;
		}
	}
	clearTimeout(retryTimer);
	retryDelay = 5000;
}

function rejection(err) {
	const data = err?.response?.data;
	const outsider = [data?.paid_by?.code, data?.shared_with?.code].includes('expense_not_member');
	return outsider ? 'jemand davon gehört nicht mehr zum Haushalt' : 'vom Server abgelehnt';
}

/** Loeschen beim Server; schon weg (404) ist auch weg. */
async function deleteOnServer(id) {
	try {
		await pb
			.collection(COLLECTION)
			.delete(id, { requestKey: null, signal: timeoutSignal(SEND_TIMEOUT_MS) });
	} catch (err) {
		if (err?.status !== 404) throw err;
	}
}

// App-weit, nicht nur auf der Ausgaben-Seite (Nav.svelte importiert dieses Modul).
if (typeof window !== 'undefined') {
	window.addEventListener('online', () => flushExpenses());
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') flushExpenses();
	});
	expenses.pending = pendingExpenses();
	setTimeout(flushExpenses, 0);
}

// --- Laden und Realtime --------------------------------------------------------

/**
 * Laedt die Ausgaben (neuste zuerst) und haengt die Realtime-Subscription an.
 * Aufruf aus einem $effect heraus; der Rueckgabewert ist das Teardown.
 */
export function syncExpenses(householdId) {
	let cancelled = false;
	// Nur beim ersten Laden "Lade …": beim Zurueckkehren steht die Liste noch da.
	// Nach einem Wechsel des Haushalts gehoert sie nicht mehr hierher -- und
	// zaehlte sonst bis zum Laden in fremden Salden mit.
	// Eine Meldung bleibt beim Neustart (`network.reconnects`) stehen: sie kann
	// sagen, dass ein Betrag nicht gespeichert ist.
	if (loadedFor !== householdId) {
		const cached = readCache(itemsKey(householdId));
		loadedFor = Array.isArray(cached) ? householdId : '';
		expenses.items = withPending(loadedFor ? cached : [], householdId);
		expenses.syncedAt = (loadedFor && readCache(syncedKey(householdId))) || '';
		expenses.fresh = false;
		expenses.error = null;
	}
	expenses.pending = pendingExpenses();
	expenses.loading = loadedFor !== householdId;

	// Abgelaufenes Token, offline weiter angemeldet (pocketbase.svelte.js): nichts
	// zu laden, aber auch nicht ewig "Lade …".
	if (!pb.authStore.isValid) {
		if (loadedFor !== householdId) expenses.error = LOAD_ERROR;
		expenses.loading = false;
		return () => {};
	}

	const filter = pb.filter('household = {:h}', { h: householdId });

	// Mehrere Laden koennen sich ueberholen, siehe syncItems().
	let started = 0;
	let applied = 0;
	const load = () => {
		// Abgelaufenes Token: als Gast kaeme eine leere Liste, alle Salden waeren 0.
		if (!pb.authStore.isValid) return Promise.resolve(false);
		const run = ++started;
		const before = changes;
		return pb
			.collection(COLLECTION)
			.getFullList({
				sort: '-created',
				expand: EXPAND,
				filter,
				requestKey: null,
				signal: timeoutSignal(LOAD_TIMEOUT_MS)
			})
			.then((records) => {
				if (cancelled) return false;
				if (run < applied) return true;
				if (before !== changes) return load();
				applied = run;
				reportNetworkOk();
				// Kam ein Senden doch an, dessen Antwort fehlte, ist der Eintrag erledigt.
				const queue = readPending();
				for (const r of records) if (queue[r.id] && !queue[r.id].del) dropPending(r.id);
				expenses.items = withPending(
					records.filter((r) => !deleting.has(r.id)),
					householdId
				);
				expenses.loading = false;
				expenses.fresh = true;
				expenses.syncedAt = new Date().toISOString();
				if (expenses.error === LOAD_ERROR) expenses.error = null;
				loadedFor = householdId;
				persist();
				writeCache(syncedKey(householdId), expenses.syncedAt);
				flushExpenses();
				return true;
			})
			.catch((err) => {
				if (cancelled) return false;
				if (run < applied) return true;
				const offline = isTransient(err);
				if (offline) reportNetworkTrouble();
				// Offline mit geladener Liste: die steht noch da, SyncStatus zeigt ihr Alter.
				// Sonst eigener Text: PocketBase antwortet englisch und ohne Bezug zur Seite.
				if (!(offline && loadedFor === householdId)) expenses.error = LOAD_ERROR;
				expenses.loading = false;
				return false;
			});
	};

	load();
	const offResync = onResync(() => {
		flushExpenses();
		return load();
	});

	// Das expand gehoert als drittes Argument dazu, sonst fehlen die Namen
	// genau bei den Eintraegen, die ueber Realtime hereinkommen.
	pb.collection(COLLECTION).subscribe(
		'*',
		(e) => {
			if (e.record.household !== householdId) return;
			changes++;
			const items = expenses.items;
			const idx = items.findIndex((x) => x.id === e.record.id);
			// Hier schon geloescht, nur beim Server noch nicht.
			if (e.action !== 'delete' && readPending()[e.record.id]?.del) return;
			// Beim Server angekommen und dort geloescht: nicht noch einmal anlegen.
			if (e.action === 'delete') dropPending(e.record.id);

			if (e.action === 'create') {
				// idx > -1 heisst: lokal schon optimistisch eingefuegt.
				if (idx === -1) items.unshift(e.record); // neuste zuerst
				else items[idx] = e.record;
			} else if (e.action === 'update') {
				if (idx > -1) items[idx] = e.record;
				else items.unshift(e.record);
			} else if (e.action === 'delete') {
				if (idx > -1) items.splice(idx, 1);
			}
			persist();
		},
		{ expand: EXPAND, filter }
	)
		// Offline scheitert der Verbindungsaufbau; neu angemeldet wird ueber
		// `network.reconnects` (ausgaben/+page.svelte).
		.catch(reportNetworkTrouble);

	return () => {
		cancelled = true;
		offResync();
		pb.collection(COLLECTION).unsubscribe('*').catch(() => {});
	};
}

/**
 * Eine Record-ID im Format, das PocketBase selbst vergibt (15 Zeichen a-z0-9).
 *
 * Die ID wird *vor* dem Speichern gebraucht, weil sie in `splitShares` den
 * Restcent verteilt: ohne sie zeigte die Vorschau im Formular eine andere
 * Aufteilung als der gespeicherte Eintrag.
 *
 * Format wie das `id`-Feld der Migration (15 Zeichen a-z0-9, entspricht ihrem
 * `autogeneratePattern`) -- weicht das eine ab, antwortet PocketBase mit 400.
 */
export function newExpenseId() {
	const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
	const bytes = crypto.getRandomValues(new Uint8Array(15));
	let out = '';
	for (const b of bytes) out += alphabet[b % alphabet.length];
	return out;
}

/**
 * Ein Fehler, dessen Text der Nutzer sehen soll. Alles ohne diese Markierung
 * ersetzt die Seite durch eine eigene Meldung -- PocketBase antwortet englisch
 * und ohne Bezug zur Seite.
 */
function userError(message) {
	const err = new Error(message);
	err.userFacing = true;
	return err;
}

/**
 * Ist der Fehler die Beschwerde, dass es diese ID schon gibt?
 * PocketBase haengt die Feldfehler eines 400ers unter `response.data`; fuer
 * eine belegte ID steht dort `id.code = "validation_not_unique"`.
 * (`err.data` des SDK ist ein Getter auf dasselbe `response` -- ein zweiter
 * Pfad dafuer waere toter Code.)
 */
function isDuplicateId(err) {
	const code = err?.response?.data?.id?.code;
	return typeof code === 'string' && code.includes('not_unique');
}

/** Steht im Record das, was gerade abgeschickt wurde? */
function matches(record, { title, amountCents, paidBy, members }) {
	const a = [...(record?.shared_with ?? [])].sort().join(',');
	const b = [...members].sort().join(',');
	return (
		record?.title === title &&
		record?.amount_cents === amountCents &&
		record?.paid_by === paidBy &&
		a === b
	);
}

/**
 * Neue Ausgabe eintragen. `sharedWith` ist die Auswahl der Bewohner, auf die
 * geteilt wird -- der Server rechnet sie nie nach.
 *
 * Ohne Netz wartet sie auf dem Geraet (`record.unsent`) und geht spaeter raus; mit
 * `queue: false` scheitert sie stattdessen.
 *
 * Wirft bei einem Fehler weiter; die Seite behaelt dann ihren Entwurf.
 *
 * @returns {Promise<{record: object, mismatch: boolean}>} `mismatch` heisst:
 * die Ausgabe lag unter dieser ID schon auf dem Server, und zwar mit *anderen*
 * Werten als gerade abgeschickt -- das Abgeschickte ist also nicht gespeichert.
 */
export async function addExpense({ id, title, amountCents, paidBy, sharedWith, queue = true }) {
	const trimmed = (title ?? '').trim();
	if (!trimmed) throw userError('Die Bezeichnung fehlt.');
	// 0 ist hier kein fehlender Betrag, sondern ein sinnloser -- er verschiebt
	// keinen Saldo. Die Meldung trennt das nicht, weil das Feld dafuer keinen
	// Unterschied macht: beides heisst "trag eine Zahl ein".
	if (!Number.isInteger(amountCents) || amountCents === 0) throw userError('Der Betrag fehlt.');
	if (Math.abs(amountCents) > AMOUNT_MAX_CENTS) throw userError('Der Betrag ist zu groß.');
	if (!paidBy) throw userError('Es fehlt, wer bezahlt hat.');

	const members = [...new Set((sharedWith ?? []).filter(Boolean))];
	if (!members.length) throw userError('Es ist niemand ausgewählt, der mitzahlt.');
	if (members.length > MEMBERS_MAX) {
		throw userError(`Höchstens ${MEMBERS_MAX} Personen können mitzahlen.`);
	}

	const sent = { title: trimmed, amountCents, paidBy, members };
	const recordId = id || newExpenseId();
	const data = {
		title: trimmed,
		amount_cents: amountCents,
		paid_by: paidBy,
		shared_with: members,
		created_by: pb.authStore.record?.id ?? '',
		household: households.activeId
	};

	// Bekannt ohne Netz (oder mit abgelaufenem Token): nicht erst 15 s auf den
	// Timeout warten. Kommt der Server doch durch, geht es gleich raus.
	if (queue && (!navigator.onLine || !network.reachable || !pb.authStore.isValid)) {
		const record = enqueue(recordId, data, false);
		flushExpenses();
		return { record, mismatch: false };
	}

	let record;
	try {
		record = await sendExpense(recordId, data);
	} catch (err) {
		if (!queue || !isTransient(err)) throw err;
		reportNetworkTrouble();
		record = enqueue(recordId, data, true);
		scheduleRetry();
		return { record, mismatch: false };
	}
	// Lag er schon mit *anderen* Werten dort (nach einer Fehlermeldung den Betrag
	// korrigiert und nochmal gesendet), darf das nicht als gespeichert durchgehen.
	// Kein `throw`: der Record ist echt und gehoert in die Liste; die Seite sagt
	// dazu, was nicht ankam.
	const mismatch = !matches(record, sent);

	// Der Server schickt denselben Record gleich noch einmal ueber die
	// Subscription -- putRow() ersetzt ihn dann, statt ihn doppelt einzufuegen.
	changes++;
	putRow(record);
	persist();

	return { record, mismatch };
}

/**
 * Eine Schuld als beglichen eintragen: eine Ausgabe, die der Schuldner bezahlt
 * und die nur auf den Glaeubiger geteilt wird. Das hebt in `computeSettlement`
 * genau diese Paarschuld auf. Das Geld selbst fliesst ausserhalb der App.
 *
 * `from` ist in der Praxis der eigene Account -- die Seite bietet es fuer die
 * eigenen Schulden an. Umgekehrt (`to` = ich) nur, wenn der Schuldner nicht
 * mehr im Haushalt ist und selbst nichts mehr eintragen kann. `toName` steht
 * im Titel, `otherName` (die Gegenseite, nicht ich) in Fehlermeldungen.
 *
 * `id` wie bei `addExpense`: ein zweiter Versuch nach verlorener Antwort soll
 * denselben Eintrag treffen, nicht einen zweiten Ausgleich anlegen.
 *
 * Ein Eintrag hat hoechstens `AMOUNT_MAX_CENTS`, eine Paarschuld ist dagegen
 * eine Summe ohne Obergrenze. Darueber hinaus wird deshalb nur bis zur Grenze
 * beglichen; der Rest bleibt stehen und laesst sich erneut begleichen.
 *
 * @returns wie `addExpense`
 */
export async function settleDebt({ id, from, to, cents, toName, otherName }) {
	if (!from || !to || from === to) throw userError('Diese Schuld lässt sich nicht begleichen.');
	if (!navigator.onLine) throw userError(OFFLINE_MESSAGE);
	if (!expenses.fresh) {
		throw userError('Die Ausgaben sind noch nicht aktuell — bitte erst aktualisieren.');
	}
	// Die angezeigte Schuld enthaelt sie schon, der Server kann sie noch ablehnen.
	if (expenses.items.some((e) => e.unsent && !e.sendError)) {
		throw userError('Es warten noch Ausgaben aufs Senden — bitte erst aktualisieren.');
	}
	try {
		return await addExpense({
			id,
			title: `Ausgleich an ${toName || 'Jemand'}`.slice(0, TITLE_MAX),
			amountCents: Math.min(cents, AMOUNT_MAX_CENTS),
			paidBy: from,
			sharedWith: [to],
			queue: false
		});
	} catch (err) {
		// Der Hook (expenses.pb.js) laesst ehemalige Mitglieder nur bis zur
		// offenen Paarschuld zu -- war inzwischen schon jemand schneller, ist sie
		// kleiner als angezeigt. Wer nie Mitglied war, faellt ganz heraus.
		const data = err?.response?.data;
		if (data?.amount_cents?.code === 'expense_settle_exceeds') {
			throw userError('Der Ausgleich ist höher als die offene Schuld — bitte die Übersicht prüfen.');
		}
		if (
			data?.shared_with?.code === 'expense_not_member' ||
			data?.paid_by?.code === 'expense_not_member'
		) {
			throw userError(
				`${otherName || toName || 'Diese Person'} gehört nicht zum Haushalt — der Ausgleich lässt sich nicht eintragen.`
			);
		}
		throw err;
	}
}

/** Ausgabe loeschen. Optimistisch, mit Rollback bei einem Fehler. */
export async function deleteExpense(expense) {
	const idx = expenses.items.findIndex((x) => x.id === expense.id);
	if (idx === -1) return;

	const entry = readPending()[expense.id];
	if (entry) {
		// Wartet noch. Nie gesendet: einfach vergessen. Sonst kann er beim Server
		// stehen und muss auch dort weg.
		if (entry.tried) updatePending(expense.id, { del: true });
		else dropPending(expense.id);
		expenses.items.splice(idx, 1);
		changes++;
		flushExpenses();
		return;
	}

	const [removed] = expenses.items.splice(idx, 1);
	deleting.add(expense.id);
	try {
		await pb.collection(COLLECTION).delete(expense.id);
	} catch (err) {
		// Ein 404 heisst: weg ist weg (jemand anders war schneller). Zuruecklegen
		// wuerde eine Zeile erzeugen, die es serverseitig nicht mehr gibt -- und
		// die bis zum Reload in jedem Saldo mitzaehlt.
		if (err?.status === 404) return;

		// Ging nur die *Antwort* verloren, ist der Record trotzdem weg. Das ist
		// der Spiegelfall zu `addExpense`, und hier nachzusehen kostet einen
		// Request auf einem Pfad, der ohnehin schiefgegangen ist. Nur wenn auch
		// das Nachsehen scheitert, bleibt es beim Zuruecklegen: eine Zeile, die
		// wieder auftaucht, ist harmloser als eine, die still verschwindet.
		try {
			await pb.collection(COLLECTION).getOne(expense.id);
		} catch (check) {
			if (check?.status === 404) return;
		}

		// Der `some`-Check ist nicht kosmetisch: kam zwischen dem `splice` oben
		// und hier ein Realtime-Event fuer denselben Record, steht er schon wieder
		// in der Liste. Ohne den Check zweimal -- und dann zaehlt
		// `computeSettlement` das Geld doppelt.
		// `expenses.items` neu lesen: ein Abgleich kann die Liste ersetzt haben.
		const items = expenses.items;
		// Nach einem Wechsel des Haushalts gehoert sie nicht in dessen Salden.
		if (removed.household === households.activeId && !items.some((x) => x.id === removed.id)) {
			items.splice(idx, 0, removed);
		}
		expenses.error = 'Die Ausgabe konnte nicht gelöscht werden.';
	} finally {
		deleting.delete(expense.id);
		changes++;
		persist();
	}
}

/* ------------------------------------------------------------------ Rechnen */

/**
 * Teilt `amountCents` in ganzen Cent auf `memberIds` auf. Die Summe der
 * Anteile ist damit *exakt* der Betrag; genau deshalb wird in Cent gerechnet
 * und nicht in Euro als Kommazahl.
 *
 * Den Rest (0 … n-1 Cent) bekommen aufeinanderfolgende Teilnehmer in
 * ID-Reihenfolge, beginnend bei einem aus `seed` (der Expense-ID) abgeleiteten
 * Startpunkt. Ohne diesen Startpunkt zahlte immer dieselbe Person -- die mit
 * der kleinsten ID -- den zusaetzlichen Cent, und das mittelt sich nie aus:
 * drei Ausgaben à 1,00 € auf drei Personen mit wechselnden Zahlern lassen sie
 * am Ende 2 Cent schulden, obwohl alle gleich viel bezahlt haben.
 *
 * Gleicher `seed` heisst gleiches Ergebnis, auf jedem Geraet.
 *
 * Ein negativer Betrag (Erstattung) ergibt negative Anteile. Gerechnet wird
 * dafuer mit dem Betrag ohne Vorzeichen und erst am Ende negiert -- `Math.floor`
 * rundet sonst nach *unten* statt zum Nullpunkt, und der "Rest" waere negativ.
 *
 * @returns {Map<string, number>} User-ID -> Anteil in Cent
 */
export function splitShares(amountCents, memberIds, seed = '') {
	const shares = new Map();
	const ids = [...new Set((memberIds ?? []).filter(Boolean))];
	if (!ids.length || !Number.isFinite(amountCents) || amountCents === 0) return shares;

	const sign = amountCents < 0 ? -1 : 1;
	const total = Math.abs(amountCents);
	const base = Math.floor(total / ids.length);
	const rest = total - base * ids.length;
	for (const id of ids) shares.set(id, base);

	const order = [...ids].sort();
	let offset = 0;
	for (const ch of String(seed)) offset = (offset * 31 + ch.charCodeAt(0)) % ids.length;
	for (let i = 0; i < rest; i++) {
		const id = order[(offset + i) % ids.length];
		shares.set(id, shares.get(id) + 1);
	}

	if (sign === -1) for (const [id, cents] of shares) shares.set(id, -cents);
	return shares;
}

/**
 * Zaehlt eine Ausgabe in der Auswertung mit?
 * Ohne Zahler oder ohne Teilnehmer gibt es nichts zu verrechnen -- der Fall
 * entsteht, wenn ein beteiligter Account geloescht wurde (siehe Migration).
 */
export function countsIn(expense) {
	return Boolean(expense?.paid_by) && (expense?.shared_with?.length ?? 0) > 0;
}

/**
 * Wer schuldet wem was, und wie steht jeder insgesamt da.
 *
 * Beide Antworten kommen aus *einem* Durchlauf ueber dasselbe Schuldbuch
 * (Schuldner -> Glaeubiger -> Cent), koennen sich also nicht widersprechen;
 * die Summe aller Salden ist 0. Der Zahler taucht als Schuldner nie auf --
 * sein eigener Anteil ist mit dem Bezahlen schon abgegolten.
 *
 * `debts` ist paarweise verrechnet und bewusst *nicht* ueber Dritte
 * zusammengelegt ("A zahlt an C statt an B"): jede Zeile laesst sich an den
 * Ausgaben zwischen genau diesen zwei Personen nachvollziehen.
 *
 * @returns {{
 *   debts: {from: string, to: string, cents: number}[],
 *   balances: Map<string, number>
 * }} `balances`: positiv = bekommt noch, negativ = schuldet noch.
 */
export function computeSettlement(items) {
	/** @type {Map<string, Map<string, number>>} Schuldner -> Glaeubiger -> Cent */
	const owed = new Map();

	for (const e of items ?? []) {
		if (!countsIn(e)) continue;
		for (const [id, cents] of splitShares(e.amount_cents, e.shared_with, e.id)) {
			if (id === e.paid_by || cents === 0) continue;

			// Bei einer Erstattung (negativer Anteil) dreht sich die Richtung um:
			// der Zahler hat das Geld bekommen und schuldet es den Teilnehmern.
			// Ein `cents < 0` einfach zu ueberspringen hiesse, die Erstattung
			// stillschweigend zu verschlucken.
			const debtor = cents > 0 ? id : e.paid_by;
			const creditor = cents > 0 ? e.paid_by : id;

			const row = owed.get(debtor) ?? new Map();
			row.set(creditor, (row.get(creditor) ?? 0) + Math.abs(cents));
			owed.set(debtor, row);
		}
	}

	const balances = new Map();
	const add = (id, cents) => balances.set(id, (balances.get(id) ?? 0) + cents);
	const debts = [];
	const done = new Set();

	for (const [a, row] of owed) {
		for (const [b, cents] of row) {
			add(a, -cents);
			add(b, cents);

			const key = a < b ? `${a}|${b}` : `${b}|${a}`;
			if (done.has(key)) continue;
			done.add(key);

			const net = (owed.get(a)?.get(b) ?? 0) - (owed.get(b)?.get(a) ?? 0);
			if (net > 0) debts.push({ from: a, to: b, cents: net });
			else if (net < 0) debts.push({ from: b, to: a, cents: -net });
		}
	}

	debts.sort((x, y) => y.cents - x.cents);
	return { debts, balances };
}

/**
 * Saldo einer Person in einem Haushalt (positiv = bekommt noch), frisch vom
 * Server -- fuer die Warnung beim Austragen eines Gastes, ohne den Store der
 * Ausgaben-Seite anzufassen.
 */
export async function balanceOf(householdId, userId) {
	const items = await pb.collection(COLLECTION).getFullList({
		filter: pb.filter('household = {:h}', { h: householdId }),
		fields: 'id,amount_cents,paid_by,shared_with',
		requestKey: null
	});
	return computeSettlement(items).balances.get(userId) ?? 0;
}

/* ------------------------------------------------------------------- Format */

/** "12,50 €" -- `cents` ist eine ganze Zahl. */
export function formatEuro(cents) {
	return ((cents ?? 0) / 100).toLocaleString('de-DE', {
		style: 'currency',
		currency: 'EUR'
	});
}

/**
 * Eingabe im Betragsfeld -> Cent, oder `null` wenn das keine brauchbare Zahl
 * ist (auch bei mehr als `AMOUNT_MAX_CENTS` und bei genau 0).
 *
 * Nimmt Komma *und* Punkt: das Feld ist `inputmode="decimal"`, und welches
 * Zeichen die Tastatur dort anbietet, entscheidet das Geraet, nicht die App.
 * Aus demselben Grund gilt neben dem Bindestrich auch das typografische Minus
 * und der Gedankenstrich als Vorzeichen -- iOS ersetzt beim Tippen gern.
 */
export function parseAmount(text) {
	const cleaned = (text ?? '')
		.replace(/[\s€]/g, '')
		.replace(/[−–—]/g, '-')
		.replace(',', '.');
	if (!/^-?\d{1,9}(\.\d{1,2})?$/.test(cleaned)) return null;

	// Ueber die Cent-Zahl runden: parseFloat('0.29') * 100 ist 28.999999999999996.
	const cents = Math.round(Number(cleaned) * 100);
	// `cents !== 0` faengt auch "-0,00" ab: -0 === 0 ist in JS wahr.
	return cents !== 0 && Math.abs(cents) <= AMOUNT_MAX_CENTS ? cents : null;
}
