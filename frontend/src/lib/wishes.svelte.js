import { pb } from './pocketbase.svelte.js';
import { households } from './households.svelte.js';

// Geschenkewuensche. Collection aus Migration 1789045200.
//
// Was hier auffaellig fehlt: ein Filter auf "nicht meine". Den braucht es
// nicht -- die API-Rules der Collection liefern die eigenen Wuensche gar nicht
// aus, auch nicht ueber Realtime. Deshalb wandert auch der Rueckgabewert von
// `create()` bei einem eigenen Wunsch bewusst *nicht* in `wishes.items`.
//
// `wisher` ist, fuer wen ein Wunsch ist; `author`, wer ihn notiert hat
// (Migration 1790773200). Weichen beide ab, ist es eine Idee fuer jemand
// anderen -- sichtbar fuer alle ausser `wisher`.
const COLLECTION = 'wishes';

// Ohne expand steht in `wisher` nur die Record-ID statt des Namens -- und ohne
// den Namen ist ein Wunschzettel wertlos.
const EXPAND = 'wisher,author';

/** Maximale Laenge von `text` -- muss mit der Migration uebereinstimmen. */
export const WISH_MAX = 200;

/** Maximale Laenge von `note` (Migration 1789131600). */
export const WISH_NOTE_MAX = 2000;

// Nur die Zahl der eigenen Wuensche, kein Inhalt -- mehr gibt der Server dazu
// nicht her (Route in pb_hooks/wishes.pb.js).
const MY_COUNT_URL = '/api/wishes/mine/count';

export const wishes = $state({
	items: [],
	loading: true,
	error: null,
	// Anzahl der *eigenen* Wuensche; null = noch unbekannt oder nicht abrufbar.
	mine: null
});

// Bewusst *kein* $state: syncWishes() laeuft in einem $effect, und ein reaktiver
// Lesezugriff dort haengt den Effekt an das, was sein eigener Ladevorgang
// anschliessend schreibt -- Endlosschleife aus Request und Neustart (CLAUDE.md).
// Haelt den Haushalt, dessen Wuensche zuletzt geladen wurden.
let loadedFor = '';

/**
 * Laedt die Wuensche der anderen (neuste zuerst) und haengt die
 * Realtime-Subscription an. Aufruf aus einem $effect heraus; der Rueckgabewert
 * ist das Teardown.
 */
export function syncWishes(householdId) {
	let cancelled = false;
	// Nur beim ersten Laden "Lade …": beim Zurueckkehren steht die Liste noch da.
	// Nach einem Wechsel des Haushalts gehoert sie aber nicht mehr hierher.
	if (loadedFor !== householdId) {
		wishes.items = [];
		wishes.mine = null;
	}
	wishes.loading = loadedFor !== householdId;
	wishes.error = null;
	const filter = pb.filter('household = {:h}', { h: householdId });

	pb.collection(COLLECTION)
		.getFullList({ sort: '-created', expand: EXPAND, filter: `${filter} && removed = false` })
		.then((records) => {
			if (cancelled) return;
			wishes.items = records;
			wishes.loading = false;
			loadedFor = householdId;
		})
		.catch((err) => {
			if (cancelled) return;
			wishes.error = err?.message ?? 'Laden fehlgeschlagen';
			wishes.loading = false;
		});

	// Die eigenen Wuensche kommen in keiner Liste vor, auch nicht ueber
	// Realtime -- ihre Zahl muss deshalb aus der eigenen Route kommen. Beim
	// Betreten der Seite ist sie ausserdem der einzige Moment, in dem ein
	// Wunsch von einem anderen Geraet derselben Person auffaellt.
	pb.send(MY_COUNT_URL, { method: 'GET', query: { household: householdId } })
		.then((res) => {
			if (!cancelled) wishes.mine = Number(res?.count ?? 0);
		})
		.catch(() => {
			// Fehlt die Zahl, fehlt nur sie: die Liste der anderen steht trotzdem.
			// Kein wishes.error -- eine rote Meldung waere groesser als der Verlust.
			if (!cancelled) wishes.mine = null;
		});

	// Das expand gehoert als drittes Argument dazu, sonst fehlt der Name genau
	// bei den Wuenschen, die ueber Realtime hereinkommen.
	// Hier *ohne* `removed = false` im Filter: das Entfernen ist ein Update auf
	// `removed = true`, und genau das muss ankommen.
	pb.collection(COLLECTION).subscribe(
		'*',
		(e) => {
			if (e.record.household !== householdId) return;
			const items = wishes.items;
			const idx = items.findIndex((x) => x.id === e.record.id);

			if (e.record.removed) {
				if (idx > -1) items.splice(idx, 1);
			} else if (e.action === 'create') {
				if (idx === -1) items.unshift(e.record); // neuste zuerst
				else items[idx] = e.record;
			} else if (e.action === 'update') {
				if (idx > -1) items[idx] = e.record;
				else items.unshift(e.record);
			} else if (e.action === 'delete') {
				if (idx > -1) items.splice(idx, 1);
			}
		},
		{ expand: EXPAND, filter }
	);

	return () => {
		cancelled = true;
		pb.collection(COLLECTION).unsubscribe('*');
	};
}

/**
 * Wunsch anlegen -- fuer sich selbst (`forUser` leer oder die eigene ID) oder
 * als Idee fuer ein anderes Mitglied des Haushalts. Der eigene Wunsch taucht
 * danach nirgends auf -- weder in `wishes.items` noch beim naechsten Laden; die
 * Idee fuer jemand anderen steht sofort in dessen Block. Wirft bei einem Fehler
 * weiter; die Seite entscheidet, was sie anzeigt (und behaelt den Entwurf).
 */
export async function addWish(text, note = '', forUser = '') {
	const trimmed = text.trim();
	if (!trimmed) return null;

	const me = pb.authStore.record?.id ?? '';
	// Ohne eigene ID wuerde die CreateRule abweisen, und der Nutzer saehe das
	// englische „Failed to create record." des SDK statt eines Grundes.
	if (!me) throw new Error('Nicht angemeldet.');
	const wisher = forUser || me;

	// `wisher` und `author` muessen mit -- die CreateRule verlangt
	// `author = @request.auth.id` und fuer `wisher` sich selbst oder ein
	// laufendes Mitglied, und sie laeuft vor dem Hook, kann die Felder also
	// nicht von ihm bekommen (docs/pitfalls/pocketbase-hooks.md).
	const record = await pb.collection(COLLECTION).create(
		{
			text: trimmed,
			note: note.trim(),
			wisher,
			author: me,
			household: households.activeId
		},
		{ expand: EXPAND }
	);

	if (wisher === me) {
		// Von hier an ist der Wunsch fuer den Wuenschenden weg -- die Zahl ist das
		// Einzige, was von ihm bleibt. Hochzaehlen statt neu zu laden: der Create
		// ist gerade durchgelaufen, die Zahl kann nur um eins hoeher sein.
		if (typeof wishes.mine === 'number') wishes.mine += 1;
	} else if (record.household === loadedFor) {
		// Das Realtime-Event fuer denselben Record kommt ebenfalls -- deshalb
		// nur einfuegen, wenn er noch nicht da ist.
		if (!wishes.items.some((x) => x.id === record.id)) wishes.items.unshift(record);
	}

	return record;
}

/**
 * Wunsch von der Liste nehmen (gekauft oder wird nicht gekauft). Kein Loeschen,
 * sondern `removed = true` -- sonst saenke der Zaehler des Wuenschenden und
 * verriete den Kauf (Migration 1791118800). Optimistisch: die Zeile
 * verschwindet sofort und kommt bei einem Fehler an ihren Platz zurueck; der
 * Fehler landet in `wishes.error`. Das Realtime-Event fuer denselben Record
 * findet danach nichts mehr und tut nichts.
 */
export async function removeWish(wish) {
	const idx = wishes.items.findIndex((x) => x.id === wish.id);
	if (idx === -1) return;
	const [removed] = wishes.items.splice(idx, 1);
	try {
		await pb.collection(COLLECTION).update(wish.id, { removed: true });
	} catch (err) {
		// Inzwischen den Haushalt gewechselt: dann gehoert die Zeile nicht mehr
		// hierher. `loadedFor` allein genuegt nicht -- es springt erst um, wenn
		// der neue Haushalt fertig geladen ist.
		if (
			removed.household === loadedFor &&
			removed.household === households.activeId &&
			!wishes.items.some((x) => x.id === removed.id)
		) {
			wishes.items.splice(Math.min(idx, wishes.items.length), 0, removed);
		}
		// 404 ist auch die Antwort, wenn die UpdateRule abweist (z. B. Mitgliedschaft
		// abgelaufen) -- das englische SDK-„not found" hilft dann niemandem.
		wishes.error =
			err?.status === 404
				? 'Entfernen nicht möglich – vielleicht bist du kein Mitglied mehr. Seite neu laden.'
				: (err?.message ?? 'Entfernen fehlgeschlagen');
	}
}

/**
 * Der lesbare Grund fuer einen fehlgeschlagenen `addWish` -- oder null, wenn es
 * keiner der erwarteten Faelle ist.
 *
 * PocketBase haengt Feldfehler eines 400ers unter `response.data.<feld>`. Den
 * Text zum Doppelten formuliert der Hook (wishes.pb.js) und legt ihn unter
 * `text` ab: nur der Server weiss, was schon auf der Liste steht.
 *
 * Es gibt aber einen zweiten Weg zum selben Ergebnis. Laufen zwei Requests
 * gleichzeitig, findet die Abfrage im Hook noch nichts und der Unique-Index
 * schlaegt zu -- dann steht der Fehler unter `text_norm`/`wisher` und
 * `response.message` ist das englische „Failed to create record.". Dieser Pfad
 * ist nicht selten: bei einem Dutzend paralleler Creates ging etwa jeder
 * zweite ueber den Index. Er kennt den vorhandenen Wortlaut nicht, deshalb die
 * kuerzere Meldung.
 *
 * `own` = false fuer eine Idee fuer jemand anderen: dort steht der Doppelte
 * nicht auf der *eigenen* Liste.
 */
export function wishErrorMessage(err, own = true) {
	const data = err?.response?.data ?? {};
	if (data.text?.message) return data.text.message;

	const clash = data.text_norm?.code ?? data.wisher?.code ?? data.author?.code ?? '';
	if (clash.includes('not_unique'))
		return own ? 'Das steht schon auf deiner Liste.' : 'Das steht schon auf der Liste.';

	// Ueber das Formular nicht erreichbar (das Textarea begrenzt selbst), aber der
	// einzige Grund, aus dem der Server `note` beanstanden kann.
	if (data.note?.message) return 'Die Beschreibung ist zu lang.';

	return null;
}
