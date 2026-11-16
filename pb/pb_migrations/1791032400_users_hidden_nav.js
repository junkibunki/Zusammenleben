/// <reference path="../pb_data/types.d.ts" />

// Ausgeblendete Seiten im Menue: JSON-Liste der Pfade (`["/gundula"]`), pro
// Person unter Profil -> Navigation gewaehlt. `null`/`[]` heisst "alles
// zeigen". Welche Pfade sich ueberhaupt ausblenden lassen, entscheidet das
// Frontend beim Lesen (`OPTIONAL_PATHS` in nav-links.svelte.js); Training
// laeuft weiter ueber `users.show_training`, weil daran serverseitig
// Erinnerungen, Folgen und Freigaben haengen.

migrate(
	(app) => {
		const users = app.findCollectionByNameOrId('users');
		if (users.fields.getByName('hidden_nav')) return;
		users.fields.add(new JSONField({ id: 'json_users_hidden_nav', name: 'hidden_nav', maxSize: 2000 }));
		app.save(users);
	},
	(app) => {
		const users = app.findCollectionByNameOrId('users');
		if (!users.fields.getByName('hidden_nav')) return;
		users.fields.removeByName('hidden_nav');
		app.save(users);
	}
);
