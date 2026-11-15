/// <reference path="../pb_data/types.d.ts" />

// Leseliste: privat pro Person, wie der Trainingsplan. Niemand sonst sieht sie,
// auch nicht die Mitbewohner -- deshalb kein Haushalt und keine Freigabe.
//
// * `status` -- "gelesen" (zaehlt fuer ein Kalenderjahr) oder "wunsch" (die
//   separate Liste "Will ich lesen"). Muss mit STATUS in
//   frontend/src/lib/books.svelte.js uebereinstimmen.
// * `year` -- Kalenderjahr, in dem das Buch gelesen wurde. Nur bei "gelesen"
//   sinnvoll; 0 = nicht gesetzt (bei Wuenschen).
// * `rating` -- Sterne 1 bis 5, 0 = noch nicht bewertet.
// * `ol_key`, `cover_id`, `published`, `pages` -- Zusatzinfos aus der
//   Vorschlagssuche (Open Library, frontend/src/lib/book-search.js).
// * `owner` kommt aus dem Request und wird von der Rule geprueft, ein Hook
//   kaeme zu spaet (docs/pitfalls/pocketbase-hooks.md). Ein Update darf ihn
//   nicht auf jemand anderen umhaengen.

const OWN = '@request.auth.id != "" && owner = @request.auth.id';

migrate(
	(app) => {
		const users = app.findCollectionByNameOrId('users');

		const books = new Collection({
			type: 'base',
			name: 'books',
			listRule: OWN,
			viewRule: OWN,
			createRule: OWN,
			updateRule: `${OWN} && (@request.body.owner:isset = false || @request.body.owner = @request.auth.id)`,
			deleteRule: OWN,
			fields: [
				{
					name: 'id',
					type: 'text',
					system: true,
					primaryKey: true,
					required: true,
					min: 15,
					max: 15,
					pattern: '^[a-z0-9]+$',
					autogeneratePattern: '[a-z0-9]{15}'
				},
				{
					name: 'owner',
					type: 'relation',
					required: true,
					collectionId: users.id,
					// Wer seinen Account loescht, nimmt seine Leseliste mit.
					cascadeDelete: true,
					maxSelect: 1
				},
				{ name: 'title', type: 'text', required: true, max: 200 },
				{ name: 'author', type: 'text', required: false, max: 200 },
				{
					name: 'status',
					type: 'select',
					required: true,
					maxSelect: 1,
					values: ['gelesen', 'wunsch']
				},
				{ name: 'year', type: 'number', required: false, onlyInt: true, min: 1900, max: 2999 },
				{ name: 'rating', type: 'number', required: false, onlyInt: true, min: 0, max: 5 },
				{ name: 'comment', type: 'text', required: false, max: 2000 },
				// Aus der Open-Library-Suche uebernommen, alle optional (0/leer =
				// nicht bekannt). `published` ohne Grenzen: Klassiker sind aelter als
				// jedes sinnvolle Minimum, manche sogar v. Chr. (negativ).
				{ name: 'ol_key', type: 'text', required: false, max: 50 },
				{ name: 'cover_id', type: 'number', required: false, onlyInt: true, min: 0 },
				{ name: 'published', type: 'number', required: false, onlyInt: true },
				{ name: 'pages', type: 'number', required: false, onlyInt: true, min: 0, max: 100000 },
				{ name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
				{ name: 'updated', type: 'autodate', onCreate: true, onUpdate: true }
			],
			indexes: ['CREATE INDEX `idx_books_owner` ON `books` (`owner`, `status`, `year`)']
		});
		app.save(books);
	},
	(app) => {
		try {
			app.delete(app.findCollectionByNameOrId('books'));
		} catch {
			// Schon weg -- nichts zu tun.
		}
	}
);
