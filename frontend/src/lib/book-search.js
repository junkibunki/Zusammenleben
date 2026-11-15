// Buchsuche ueber Open Library (https://openlibrary.org/dev/docs/api/search):
// kostenlos, ohne Schluessel, CORS offen. Der Browser fragt direkt an -- der
// Suchbegriff geht also an openlibrary.org, nicht ueber unseren Server.

const SEARCH = 'https://openlibrary.org/search.json';
const FIELDS = 'key,title,subtitle,author_name,first_publish_year,cover_i,number_of_pages_median';

/** Ab so vielen Zeichen wird gesucht. */
export const MIN_QUERY = 3;

/** Leere Zusatzinfos -- so steht ein Buch ohne Treffer aus der Suche da. */
export const NO_META = { ol_key: '', cover_id: 0, published: 0, pages: 0 };

/** Cover-URL zur `cover_id`; Groesse "S" (Liste) oder "M" (Vorschlag). */
export function coverUrl(coverId, size = 'S') {
	return coverId ? `https://covers.openlibrary.org/b/id/${coverId}-${size}.jpg` : '';
}

/**
 * Bis zu `limit` Treffer zu `query`, normalisiert auf
 * `{ title, author, ol_key, cover_id, published, pages }`. Wirft bei Netz-
 * oder HTTP-Fehlern (auch `AbortError`, wenn `signal` abbricht).
 */
export async function searchBooks(query, { signal, limit = 6 } = {}) {
	const q = query.trim();
	if (q.length < MIN_QUERY) return [];
	const url = `${SEARCH}?${new URLSearchParams({ q, fields: FIELDS, limit: String(limit), lang: 'de' })}`;
	const res = await fetch(url, { signal });
	if (!res.ok) throw new Error(`Buchsuche: HTTP ${res.status}`);
	const json = await res.json();
	return (json.docs ?? []).map((d) => ({
		title: [d.title, d.subtitle].filter(Boolean).join(': ').slice(0, 200),
		author: (d.author_name ?? []).slice(0, 3).join(', ').slice(0, 200),
		ol_key: String(d.key ?? '').slice(0, 50),
		cover_id: Number.isInteger(d.cover_i) && d.cover_i > 0 ? d.cover_i : 0,
		published: Number.isInteger(d.first_publish_year) ? d.first_publish_year : 0,
		pages: Number.isInteger(d.number_of_pages_median) ? Math.min(d.number_of_pages_median, 100000) : 0
	}));
}
