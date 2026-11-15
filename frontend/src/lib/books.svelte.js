import { pb } from './pocketbase.svelte.js';

// Leseliste, privat pro Person. Collection aus Migration 1790946000.
const COLLECTION = 'books';

/** "gelesen" zaehlt fuer ein Kalenderjahr, "wunsch" ist die Liste "Will ich lesen". */
export const STATUS = ['gelesen', 'wunsch'];

/** Maximale Laengen -- muessen mit der Migration uebereinstimmen. */
export const TITLE_MAX = 200;
export const AUTHOR_MAX = 200;
export const COMMENT_MAX = 2000;

export const books = $state({
	items: [],
	loading: true,
	error: null
});

/**
 * Welcher Reiter und welches Jahr der Liste offen sind. Im Modul statt in der
 * Seite, damit die Liste nach der Bearbeiten-Seite genau so wieder dasteht.
 */
export const bookView = $state({ tab: 'gelesen', year: new Date().getFullYear() });

// Bewusst *kein* $state: syncBooks() laeuft in einem $effect (CLAUDE.md).
// Pro Nutzer: nach Ab- und Anmelden im selben Tab darf die Liste der vorigen
// Person nicht stehen bleiben -- sie ist privat.
let loadedFor = '';

export function currentYear() {
	return new Date().getFullYear();
}

/** Gelesene Buecher eines Jahres, zuletzt eingetragene zuerst. */
export function readIn(items, year) {
	return items
		.filter((b) => b.status === 'gelesen' && b.year === year)
		.sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''));
}

/** Die Wunschliste, aelteste zuerst -- wer zuerst draufkam, ist zuerst dran. */
export function wishlist(items) {
	return items
		.filter((b) => b.status === 'wunsch')
		.sort((a, b) => (a.created ?? '').localeCompare(b.created ?? ''));
}

/** Alle Jahre mit gelesenen Buechern, dazu immer das laufende; neustes zuerst. */
export function yearsOf(items) {
	const set = new Set([currentYear()]);
	for (const b of items) if (b.status === 'gelesen' && b.year) set.add(b.year);
	return [...set].sort((a, b) => b - a);
}

/**
 * Laedt die eigene Liste und haengt die Realtime-Subscription an (zweites
 * Geraet derselben Person). Aufruf aus einem $effect; Rueckgabe ist das Teardown.
 */
export function syncBooks(userId) {
	let cancelled = false;
	if (loadedFor !== userId) books.items = [];
	books.loading = loadedFor !== userId;
	books.error = null;

	pb.collection(COLLECTION)
		.getFullList({ sort: '-created' })
		.then((records) => {
			if (cancelled) return;
			books.items = records;
			books.loading = false;
			loadedFor = userId;
		})
		.catch((err) => {
			if (cancelled) return;
			books.error = err?.message ?? 'Laden fehlgeschlagen';
			books.loading = false;
		});

	pb.collection(COLLECTION).subscribe('*', (e) => {
		const items = books.items;
		const idx = items.findIndex((x) => x.id === e.record.id);
		if (e.action === 'create' || e.action === 'update') {
			if (idx === -1) items.push(e.record);
			else items[idx] = e.record;
		} else if (e.action === 'delete') {
			if (idx > -1) items.splice(idx, 1);
		}
	});

	return () => {
		cancelled = true;
		pb.collection(COLLECTION).unsubscribe('*');
	};
}

/** Nur die Felder, die die Seite setzen darf -- getrimmt und begrenzt. */
function clean(data) {
	const status = STATUS.includes(data.status) ? data.status : 'wunsch';
	const rating = Number(data.rating) || 0;
	const int = (v) => (Number.isInteger(Number(v)) ? Number(v) : 0);
	return {
		ol_key: String(data.ol_key ?? '').slice(0, 50),
		cover_id: Math.max(0, int(data.cover_id)),
		published: int(data.published),
		pages: Math.max(0, int(data.pages)),
		title: String(data.title ?? '').trim(),
		author: String(data.author ?? '').trim(),
		status,
		year: status === 'gelesen' ? Number(data.year) || currentYear() : 0,
		rating: status === 'gelesen' ? Math.min(5, Math.max(0, Math.round(rating))) : 0,
		comment: status === 'gelesen' ? String(data.comment ?? '').trim() : ''
	};
}

/** Buch anlegen. Wirft bei einem Fehler weiter -- die Seite behaelt den Entwurf. */
export async function addBook(data) {
	const body = clean(data);
	if (!body.title) return null;
	const record = await pb
		.collection(COLLECTION)
		.create({ ...body, owner: pb.authStore.record?.id ?? '' });
	// Die Subscription schickt denselben Record gleich noch einmal.
	if (!books.items.some((b) => b.id === record.id)) books.items.push(record);
	return record;
}

/**
 * Buch aendern (auch: von "wunsch" nach "gelesen" schieben). Optimistisch,
 * Rollback bei einem Fehler. Wirft weiter, damit der Dialog offen bleiben kann.
 */
export async function updateBook(book, data) {
	const body = clean({ ...book, ...data });
	if (!body.title) return;
	const before = { ...book };
	Object.assign(book, body);
	try {
		const record = await pb.collection(COLLECTION).update(book.id, body);
		Object.assign(book, record);
	} catch (err) {
		Object.assign(book, before);
		throw err;
	}
}

/**
 * Ein Buch fuer die Bearbeiten-Seite: aus der geladenen Liste, sonst (Deeplink,
 * Neuladen der Seite) vom Server. Wirft bei einem Fehler weiter (404 = weg).
 */
export async function loadBook(id) {
	// `owner` mitpruefen: nach einem Nutzerwechsel kann die Liste noch die der
	// vorigen Person sein, bis syncBooks() sie leert.
	const known = books.items.find((b) => b.id === id && b.owner === pb.authStore.record?.id);
	if (known) return known;
	return pb.collection(COLLECTION).getOne(id);
}

/**
 * Buch loeschen. Optimistisch aus der Liste, Rollback bei einem Fehler; wirft
 * weiter, damit die Bearbeiten-Seite stehen bleibt und den Fehler zeigt.
 */
export async function deleteBook(book) {
	const idx = books.items.findIndex((b) => b.id === book.id);
	const removed = idx > -1 ? books.items.splice(idx, 1)[0] : null;
	try {
		await pb.collection(COLLECTION).delete(book.id);
	} catch (err) {
		if (removed && !books.items.some((b) => b.id === removed.id)) {
			books.items.splice(Math.min(idx, books.items.length), 0, removed);
		}
		throw err;
	}
}
