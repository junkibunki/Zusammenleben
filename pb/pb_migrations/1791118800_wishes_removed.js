/// <reference path="../pb_data/types.d.ts" />

// Wuensche entfernen: wer ein Geschenk gekauft hat (oder es nicht kaufen wird),
// nimmt es von der Liste. Das ist bewusst *kein* Loeschen, sondern ein Haken
// `removed`:
//
// * Der Zaehler der eigenen Wuensche (wishes.pb.js) zaehlt weiter mit. Saenke
//   er, wuesste `wisher` beim naechsten Oeffnen, dass etwas gekauft wurde --
//   bei nur einem Wunsch sogar, welcher.
// * Aus demselben Grund findet die Doppel-Pruefung eines *eigenen* Wunsches
//   auch entfernte: sonst ginge „Buch" auf einmal wieder durch.
//
// List-/ViewRule bleiben unveraendert, entfernte Wuensche sind fuer die anderen
// also weiter abrufbar; der Client filtert sie. Das ist noetig, damit das
// Realtime-Update mit `removed = true` die anderen ueberhaupt erreicht --
// PocketBase prueft die ListRule gegen den *neuen* Stand.
//
// UpdateRule: wer den Wunsch sieht (laufendes Mitglied, nicht `wisher`), darf
// genau eines: `removed` auf true setzen. Jedes andere Feld im Body weist die
// Rule ab. Kommt ein Feld dazu, gehoert es hier in die Liste.
//
// Der Unique-Index gilt nur noch fuer nicht entfernte Wuensche: eine entfernte
// Idee darf ihr Autor erneut notieren, ohne an einem unsichtbaren Doppelten zu
// scheitern. Eigene Wuensche haelt die Doppel-Pruefung im Hook.

const ACTIVE = (a) =>
	`(@collection.memberships:${a}.until ?= "" || @collection.memberships:${a}.until ?> @now)`;

const memberOf = (field) =>
	'@request.auth.id != "" && ' +
	'@collection.memberships:mine.user ?= @request.auth.id && ' +
	`@collection.memberships:mine.household ?= ${field} && ` +
	ACTIVE('mine');

const FIXED = ['text', 'text_norm', 'note', 'wisher', 'author', 'household'];

const UPDATE =
	`${memberOf('household')} && wisher != @request.auth.id && ` +
	'@request.body.removed = true && ' +
	FIXED.map((f) => `@request.body.${f}:isset = false`).join(' && ');

const INDEX_OLD =
	'CREATE UNIQUE INDEX `idx_wishes_dedupe` ON `wishes` (`household`, `wisher`, `author`, `text_norm`)';
const INDEX_NEW = `${INDEX_OLD} WHERE \`removed\` = FALSE`;
const INDEX_CREATED = 'CREATE INDEX `idx_wishes_created` ON `wishes` (`created`)';

migrate(
	(app) => {
		let wishes = app.findCollectionByNameOrId('wishes');
		if (!wishes.fields.getByName('removed')) {
			wishes.fields.add(new BoolField({ id: 'bool_wishes_removed', name: 'removed' }));
			app.save(wishes);
		}

		// Erst nach dem Feld: PocketBase prueft Rule und Index beim Speichern.
		wishes = app.findCollectionByNameOrId('wishes');
		wishes.updateRule = UPDATE;
		wishes.indexes = [INDEX_NEW, INDEX_CREATED];
		app.save(wishes);
	},
	(app) => {
		// Entfernte Wuensche haetten ohne das Feld keinen Platz mehr -- sie
		// staenden wieder auf der Liste.
		app.db().newQuery('DELETE FROM wishes WHERE removed = TRUE').execute();

		const wishes = app.findCollectionByNameOrId('wishes');
		wishes.updateRule = null;
		wishes.indexes = [INDEX_OLD, INDEX_CREATED];
		if (wishes.fields.getByName('removed')) wishes.fields.removeByName('removed');
		app.save(wishes);
	}
);
