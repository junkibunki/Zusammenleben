/// <reference path="../pb_data/types.d.ts" />

// MCP-Server (Model Context Protocol, Transport "Streamable HTTP" ohne SSE):
// Claude legt damit Eintraege an, traegt Training ein, parkt Gundula usw.
// Angemeldet wird mit dem normalen PocketBase-Token im Header
// `Authorization` (Einrichtung im README).
//
// Kein Tool liest oder schreibt Records direkt (nur describe_collection liest
// das Schema, ohne versteckte Felder). Jedes ruft die *eigene* REST-API
// ueber 127.0.0.1 auf und reicht den Token des Aufrufers durch. Damit gelten
// genau dieselben API-Rules und Request-Hooks wie in der App (Push bei neuem
// Eintrag, Pruefung der Saetze, Feed) -- ein `$app.save()` hier wuerde die
// Rules umgehen und die Request-Hooks gar nicht ausloesen.

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST = PROTOCOL_VERSIONS[0];
const BODY_MAX = 1 << 20;
const PER_PAGE_DEFAULT = 50;
const PER_PAGE_MAX = 200;
const TIMEOUT = 30;
const ID = /^[A-Za-z0-9]{1,50}$/;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const ITEMS_MAX = 50;
// Grenzen der Felder von `items` (Migrationen 1756000000/1756000006).
const ITEM_LIMITS = { name: 200, quantity: 100, note: 2000 };

// Was Claude ueber die generischen Tools erreichen darf, mit einem Satz zur
// Bedeutung. Push-Abos, Push-Schluessel und Satzpausen-Timer fehlen bewusst;
// `users` nur lesend (E-Mail und Passwort sollen nicht per Chat wechseln).
const COLLECTIONS = {
	items: 'Einträge auf dem Einkaufszettel eines Haushalts.',
	categories: 'Kategorien des Zettels pro Haushalt (schreiben nur Haupt-Mitglieder).',
	households: 'Haushalte; car_name ist der Name des Autos.',
	memberships: 'Mitgliedschaften (nur lesbar).',
	car_location: 'Standort von Gundula, dem Auto. Ein Record pro Haushalt, ID = Haushalts-ID.',
	ideas: 'Feed der Erweiterungsvorschläge für die App.',
	expenses: 'Geteilte Ausgaben eines Haushalts (amount in Cent).',
	wishes: 'Wünsche der anderen (eigene sind unsichtbar).',
	together: '"Müssen wir mal machen": gemeinsame Vorhaben.',
	together_comments: 'Kommentare zu Vorhaben.',
	books: 'Private Leseliste.',
	training_plans: 'Trainingsplan (ein Record pro Person).',
	training_workouts: 'Trainings (z.B. "Push") im eigenen Plan.',
	training_exercises: 'Übungen eines Trainings mit Zielwerten.',
	training_logs: 'Eingetragene Sätze: ein Record pro Übung und Tag.',
	training_sessions: 'Dauer eines Trainingstages.',
	training_bodyweight: 'Körpergewicht pro Tag.',
	training_routes: 'Aufgezeichnete Strecken (Cardio).',
	training_posts: 'App-weiter Trainings-Feed.',
	training_follows: 'Wem man im Feed folgt.',
	users: 'Personen (nur lesbar).'
};
const READ_ONLY = { memberships: true, users: true };

const INSTRUCTIONS = `Server der Familien-App "Einkaufsliste" (PocketBase). Alle Aufrufe laufen mit den Rechten der angemeldeten Person.

Zuerst whoami aufrufen: liefert die eigene ID, die Haushalte und das heutige Datum (Europe/Berlin).

Für die häufigen Aufgaben gibt es eigene Tools: get_shopping_list, add_shopping_items, park_gundula, log_training. Alles andere über list_records / get_record / create_record / update_record / delete_record; vor einem create/update describe_collection aufrufen, um die Felder zu sehen.

Regeln des Datenmodells:
- Einkaufszettel (items): name, quantity, note, category (Relation auf categories des Haushalts), household, added_by = eigene ID. Abhaken: done=true und done_by = eigene ID; zurücknehmen: done=false, done_by="".
- Gundula (car_location): Record-ID = Haushalts-ID; lat/lng, parked_by = eigene ID, parked_at = jetzt.
- Training: training_plans -> training_workouts -> training_exercises. training_logs: genau ein Record pro (exercise, date), date als YYYY-MM-DD, sets = [{weight (kg), reps, seconds, warmup}].
- Filter und Sortierung folgen der PocketBase-Syntax, z.B. filter: household = "abc" && done = false.`;

// --- Tools ---------------------------------------------------------------------

const householdArg = {
	type: 'string',
	description: 'ID oder Name des Haushalts. Leer: der einzige bzw. der Haupthaushalt.'
};
const collectionArg = { type: 'string', enum: Object.keys(COLLECTIONS) };
const expandArg = { type: 'string', description: 'Relationen mitladen, z.B. "category,added_by".' };

const TOOLS = [
	{
		name: 'whoami',
		title: 'Wer bin ich',
		description: 'Eigene Person, laufende Haushalte (mit Rolle) und das heutige Datum.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true }
	},
	{
		name: 'get_shopping_list',
		title: 'Einkaufszettel lesen',
		description: 'Einträge auf dem Einkaufszettel eines Haushalts, mit Kategorie.',
		inputSchema: {
			type: 'object',
			properties: {
				household: householdArg,
				include_done: { type: 'boolean', description: 'Auch abgehakte Einträge. Standard: nein.' }
			}
		},
		annotations: { readOnlyHint: true }
	},
	{
		name: 'add_shopping_items',
		title: 'Auf den Einkaufszettel setzen',
		description:
			'Setzt einen oder mehrere Artikel auf den Zettel. Kategorie per Name; unbekannte Kategorien brechen ab, bevor etwas angelegt ist.',
		inputSchema: {
			type: 'object',
			properties: {
				household: householdArg,
				items: {
					type: 'array',
					minItems: 1,
					maxItems: 50,
					items: {
						type: 'object',
						properties: {
							name: { type: 'string', description: 'Artikel, z.B. "Milch".' },
							quantity: { type: 'string', description: 'Menge, z.B. "2 l".' },
							note: { type: 'string', description: 'Beschreibung.' },
							category: { type: 'string', description: 'Name der Kategorie, z.B. "Drogerie".' }
						},
						required: ['name']
					}
				}
			},
			required: ['items']
		}
	},
	{
		name: 'park_gundula',
		title: 'Gundula parken',
		description: 'Setzt den Standort von Gundula (dem Auto) auf die Koordinaten.',
		inputSchema: {
			type: 'object',
			properties: {
				household: householdArg,
				lat: { type: 'number', minimum: -90, maximum: 90 },
				lng: { type: 'number', minimum: -180, maximum: 180 }
			},
			required: ['lat', 'lng']
		}
	},
	{
		name: 'log_training',
		title: 'Sätze eintragen',
		description:
			'Trägt Sätze zu einer eigenen Übung an einem Tag ein. Gibt es für den Tag schon Sätze, werden die neuen angehängt (replace=true ersetzt sie).',
		inputSchema: {
			type: 'object',
			properties: {
				exercise: { type: 'string', description: 'ID oder Name der Übung.' },
				workout: { type: 'string', description: 'ID oder Name des Trainings, falls der Übungsname mehrdeutig ist.' },
				date: { type: 'string', description: 'YYYY-MM-DD. Standard: heute.' },
				sets: {
					type: 'array',
					maxItems: 30,
					items: {
						type: 'object',
						properties: {
							weight: { type: 'number', description: 'kg' },
							reps: { type: 'integer' },
							seconds: { type: 'integer', description: 'Für Halteübungen.' },
							warmup: { type: 'boolean' }
						}
					}
				},
				note: { type: 'string' },
				replace: { type: 'boolean' }
			},
			required: ['exercise', 'sets']
		}
	},
	{
		name: 'describe_collection',
		title: 'Felder einer Collection',
		description: 'Felder (Name, Typ, Pflicht, Grenzen, Relationen) einer Collection.',
		inputSchema: { type: 'object', properties: { collection: collectionArg }, required: ['collection'] },
		annotations: { readOnlyHint: true }
	},
	{
		name: 'list_records',
		title: 'Records auflisten',
		description: 'Records einer Collection, mit PocketBase-Filter und Sortierung.',
		inputSchema: {
			type: 'object',
			properties: {
				collection: collectionArg,
				filter: { type: 'string', description: 'z.B. done = false && household = "abc"' },
				sort: { type: 'string', description: 'z.B. "-created" oder "sort,name".' },
				expand: expandArg,
				fields: { type: 'string', description: 'Nur diese Felder, z.B. "id,name".' },
				page: { type: 'integer', minimum: 1 },
				perPage: { type: 'integer', minimum: 1, maximum: PER_PAGE_MAX }
			},
			required: ['collection']
		},
		annotations: { readOnlyHint: true }
	},
	{
		name: 'get_record',
		title: 'Record lesen',
		description: 'Einen Record per ID.',
		inputSchema: {
			type: 'object',
			properties: { collection: collectionArg, id: { type: 'string' }, expand: expandArg },
			required: ['collection', 'id']
		},
		annotations: { readOnlyHint: true }
	},
	{
		name: 'create_record',
		title: 'Record anlegen',
		description: 'Legt einen Record an. Felder siehe describe_collection.',
		inputSchema: {
			type: 'object',
			properties: { collection: collectionArg, data: { type: 'object' }, expand: expandArg },
			required: ['collection', 'data']
		}
	},
	{
		name: 'update_record',
		title: 'Record ändern',
		description: 'Ändert die übergebenen Felder eines Records.',
		inputSchema: {
			type: 'object',
			properties: { collection: collectionArg, id: { type: 'string' }, data: { type: 'object' }, expand: expandArg },
			required: ['collection', 'id', 'data']
		}
	},
	{
		name: 'delete_record',
		title: 'Record löschen',
		description: 'Löscht einen Record endgültig (abhängige Records können mitgehen, z.B. der Verlauf einer Übung).',
		inputSchema: {
			type: 'object',
			properties: { collection: collectionArg, id: { type: 'string' } },
			required: ['collection', 'id']
		},
		annotations: { destructiveHint: true }
	}
];

// --- Aufruf der eigenen API -----------------------------------------------------

/** Fehler, den Claude als Tool-Ergebnis sieht (isError), nicht als Protokollfehler. */
function fail(message) {
	const err = new Error(message);
	err.toolError = true;
	throw err;
}

function query(params) {
	const parts = [];
	for (const key of Object.keys(params)) {
		const value = params[key];
		if (value === undefined || value === null || value === '') continue;
		parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
	}
	return parts.length ? `?${parts.join('&')}` : '';
}

/** collectionId/collectionName stehen an jedem Record und sagen Claude nichts. */
function slim(value) {
	if (Array.isArray(value)) return value.map(slim);
	if (value && typeof value === 'object') {
		const out = {};
		for (const key of Object.keys(value)) {
			if (key === 'collectionId' || key === 'collectionName') continue;
			out[key] = slim(value[key]);
		}
		return out;
	}
	return value;
}

function api(ctx, method, path, body) {
	const res = $http.send({
		url: ctx.base + path,
		method,
		headers: { Authorization: ctx.token, 'Content-Type': 'application/json' },
		body: body === undefined ? '' : JSON.stringify(body),
		timeout: TIMEOUT
	});
	// Ueber toString + JSON.parse statt res.json: das sind echte JS-Arrays,
	// keine Go-Slices, auf die Array.isArray nicht anspringt.
	const text = toString(res.body);
	let data = null;
	if (text) {
		try {
			data = JSON.parse(text);
		} catch {
			data = { message: text };
		}
	}
	if (res.statusCode >= 400) {
		let message = (data && data.message) || `HTTP ${res.statusCode}`;
		const fields = (data && data.data) || {};
		const details = Object.keys(fields).map((key) => `${key}: ${(fields[key] && fields[key].message) || fields[key]}`);
		if (details.length) message += ` (${details.join('; ')})`;
		fail(`${res.statusCode}: ${message}`);
	}
	return slim(data);
}

function collectionOf(args, write) {
	const name = String(args.collection || '');
	if (!Object.prototype.hasOwnProperty.call(COLLECTIONS, name)) fail(`Unbekannte Collection "${name}".`);
	if (write && READ_ONLY[name]) fail(`"${name}" ist nur lesbar.`);
	return name;
}

function idOf(value, label) {
	const id = String(value || '');
	if (!ID.test(id)) fail(`Ungültige ${label || 'ID'} "${id}".`);
	return id;
}

function records(ctx, collection, params) {
	return api(ctx, 'GET', `/api/collections/${collection}/records${query(params)}`);
}

/** Alle Seiten einer Liste (fuer die kleinen Mengen hier: Haushalte, Kategorien, Uebungen). */
function allRecords(ctx, collection, params) {
	const out = [];
	for (let page = 1; page <= 20; page++) {
		const res = records(ctx, collection, Object.assign({}, params, { page, perPage: PER_PAGE_MAX }));
		for (const r of res.items) out.push(r);
		if (page >= res.totalPages) break;
	}
	return out;
}

function today() {
	return require(`${__hooks}/training-lib.js`).berlin(Date.now()).date;
}

function sameName(a, b) {
	return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

// --- Haushalte ------------------------------------------------------------------

/** Laufende Mitgliedschaften (leeres oder kuenftiges `until`). */
function myHouseholds(ctx) {
	const list = allRecords(ctx, 'memberships', {
		filter: `user = "${ctx.me.id}" && (until = "" || until > @now)`,
		expand: 'household'
	});
	return list.map((m) => {
		const h = (m.expand && m.expand.household) || {};
		return { id: m.household, name: h.name || '', car_name: h.car_name || '', role: m.role, until: m.until || '' };
	});
}

function pickHousehold(ctx, wanted) {
	const list = myHouseholds(ctx);
	const names = list.map((h) => `${h.name} (${h.id})`).join(', ') || 'keine';
	if (wanted) {
		const hit = list.find((h) => h.id === wanted) || list.find((h) => sameName(h.name, wanted));
		if (!hit) fail(`Haushalt "${wanted}" nicht gefunden. Deine Haushalte: ${names}.`);
		return hit;
	}
	if (list.length === 1) return list[0];
	const main = list.find((h) => h.role === 'haupt');
	if (main) return main;
	fail(list.length ? `Mehrere Haushalte, bitte "household" angeben: ${names}.` : 'Du bist in keinem Haushalt.');
}

// --- Tool-Implementierungen --------------------------------------------------------

const HANDLERS = {
	whoami(ctx) {
		return {
			user: { id: ctx.me.id, name: ctx.me.getString('name'), email: ctx.me.email() },
			households: myHouseholds(ctx),
			today: today()
		};
	},

	get_shopping_list(ctx, args) {
		const household = pickHousehold(ctx, args.household);
		let filter = `household = "${household.id}"`;
		if (!args.include_done) filter += ' && done = false';
		const items = allRecords(ctx, 'items', { filter, sort: 'created', expand: 'category,added_by,done_by' });
		return {
			household: household.name,
			items: items.map((i) => {
				const ex = i.expand || {};
				return {
					id: i.id,
					name: i.name,
					quantity: i.quantity || undefined,
					note: i.note || undefined,
					category: (ex.category && ex.category.name) || undefined,
					done: i.done,
					added_by: (ex.added_by && ex.added_by.name) || undefined,
					done_by: (ex.done_by && ex.done_by.name) || undefined
				};
			})
		};
	},

	add_shopping_items(ctx, args) {
		const household = pickHousehold(ctx, args.household);
		const wanted = Array.isArray(args.items) ? args.items : [];
		if (!wanted.length) fail('Keine Artikel übergeben.');

		if (wanted.length > ITEMS_MAX) fail(`Höchstens ${ITEMS_MAX} Artikel auf einmal.`);

		const categories = allRecords(ctx, 'categories', { filter: `household = "${household.id}"`, sort: 'sort' });
		// Erst alles pruefen, dann anlegen: sonst steht bei einem Tippfehler die
		// halbe Liste schon auf dem Zettel, und ein Wiederholen legt sie doppelt an.
		const rows = wanted.map((item) => {
			const name = String((item && item.name) || '').trim();
			if (!name) fail('Ein Artikel hat keinen Namen.');
			for (const key of Object.keys(ITEM_LIMITS)) {
				const value = key === 'name' ? name : String(item[key] || '');
				if (value.length > ITEM_LIMITS[key]) fail(`"${name}": ${key} ist länger als ${ITEM_LIMITS[key]} Zeichen.`);
			}
			let category = '';
			if (item.category) {
				const hit = categories.find((c) => sameName(c.name, item.category));
				if (!hit) {
					fail(
						`Kategorie "${item.category}" gibt es in ${household.name} nicht. Vorhanden: ${categories.map((c) => c.name).join(', ') || 'keine'}.`
					);
				}
				category = hit.id;
			}
			return {
				household: household.id,
				name,
				quantity: item.quantity ? String(item.quantity) : '',
				note: item.note ? String(item.note) : '',
				category,
				done: false,
				added_by: ctx.me.id
			};
		});

		// Scheitert trotzdem einer (Rule, Netz), sagt das Ergebnis genau, was
		// schon steht -- sonst legt ein Wiederholen die ersten Artikel doppelt an.
		const created = [];
		const failed = [];
		for (const row of rows) {
			try {
				const r = api(ctx, 'POST', '/api/collections/items/records', row);
				created.push({ id: r.id, name: r.name });
			} catch (err) {
				if (!err || !err.toolError) throw err;
				failed.push({ name: row.name, error: err.message });
			}
		}
		if (failed.length) {
			fail(
				`Nicht angelegt: ${JSON.stringify(failed)}. Schon auf dem Zettel (nicht erneut anlegen): ${JSON.stringify(created)}.`
			);
		}
		return { household: household.name, created };
	},

	park_gundula(ctx, args) {
		const lat = Number(args.lat);
		const lng = Number(args.lng);
		if (!isFinite(lat) || !isFinite(lng)) fail('lat und lng müssen Zahlen sein.');
		const household = pickHousehold(ctx, args.household);
		const record = api(ctx, 'PATCH', `/api/collections/car_location/records/${household.id}`, {
			lat,
			lng,
			parked_by: ctx.me.id,
			parked_at: new Date().toISOString()
		});
		return {
			car: household.car_name || 'Gundula',
			household: household.name,
			lat: record.lat,
			lng: record.lng,
			parked_at: record.parked_at
		};
	},

	log_training(ctx, args) {
		const date = args.date ? String(args.date) : today();
		if (!DATE.test(date)) fail(`Datum "${date}" ist nicht YYYY-MM-DD.`);
		const sets = Array.isArray(args.sets) ? args.sets : [];

		const exercises = allRecords(ctx, 'training_exercises', { filter: `user = "${ctx.me.id}"` });
		let hits = exercises.filter((x) => x.id === args.exercise);
		if (!hits.length) hits = exercises.filter((x) => sameName(x.name, args.exercise));
		if (hits.length > 1 && args.workout) {
			const workouts = allRecords(ctx, 'training_workouts', { filter: `user = "${ctx.me.id}"` });
			const w = workouts.find((x) => x.id === args.workout) || workouts.find((x) => sameName(x.name, args.workout));
			if (w) hits = hits.filter((x) => x.workout === w.id);
		}
		if (!hits.length) {
			fail(`Übung "${args.exercise}" nicht gefunden. Vorhanden: ${exercises.map((x) => x.name).join(', ') || 'keine'}.`);
		}
		if (hits.length > 1) fail(`Übung "${args.exercise}" gibt es in mehreren Trainings, bitte "workout" angeben.`);
		const exercise = hits[0];

		const existing = records(ctx, 'training_logs', {
			filter: `exercise = "${exercise.id}" && date = "${date}"`,
			perPage: 1
		}).items[0];

		const data = { sets: existing && !args.replace ? (existing.sets || []).concat(sets) : sets };
		if (args.note !== undefined) data.note = String(args.note);

		const record = existing
			? api(ctx, 'PATCH', `/api/collections/training_logs/records/${existing.id}`, data)
			: api(
					ctx,
					'POST',
					'/api/collections/training_logs/records',
					Object.assign({ user: ctx.me.id, exercise: exercise.id, date }, data)
				);
		return { exercise: exercise.name, date, sets: record.sets, note: record.note || undefined };
	},

	describe_collection(ctx, args) {
		const name = collectionOf(args, false);
		const collection = ctx.app.findCollectionByNameOrId(name);
		const out = [];
		for (const goField of collection.fields) {
			// `type` ist eine Methode des Go-Felds und fehlt im JSON.stringify.
			const f = JSON.parse(JSON.stringify(goField));
			if (f.hidden || f.system) continue;
			const field = { name: f.name, type: goField.type() };
			if (f.required) field.required = true;
			for (const key of ['min', 'max', 'maxSelect', 'values', 'pattern', 'onlyInt']) {
				if (f[key] !== undefined && f[key] !== null && f[key] !== '' && f[key] !== 0 && f[key] !== false) {
					field[key] = f[key];
				}
			}
			if (f.collectionId) {
				try {
					field.relation = ctx.app.findCollectionByNameOrId(f.collectionId).name;
				} catch {
					field.relation = f.collectionId;
				}
			}
			out.push(field);
		}
		return { collection: name, about: COLLECTIONS[name], readOnly: Boolean(READ_ONLY[name]), fields: out };
	},

	list_records(ctx, args) {
		const collection = collectionOf(args, false);
		const perPage = Math.min(Math.max(parseInt(args.perPage, 10) || PER_PAGE_DEFAULT, 1), PER_PAGE_MAX);
		return records(ctx, collection, {
			filter: args.filter,
			sort: args.sort,
			expand: args.expand,
			fields: args.fields,
			page: Math.max(parseInt(args.page, 10) || 1, 1),
			perPage
		});
	},

	get_record(ctx, args) {
		const collection = collectionOf(args, false);
		const id = idOf(args.id);
		return api(ctx, 'GET', `/api/collections/${collection}/records/${id}${query({ expand: args.expand })}`);
	},

	create_record(ctx, args) {
		const collection = collectionOf(args, true);
		if (!args.data || typeof args.data !== 'object') fail('"data" fehlt.');
		return api(ctx, 'POST', `/api/collections/${collection}/records${query({ expand: args.expand })}`, args.data);
	},

	update_record(ctx, args) {
		const collection = collectionOf(args, true);
		const id = idOf(args.id);
		if (!args.data || typeof args.data !== 'object') fail('"data" fehlt.');
		return api(ctx, 'PATCH', `/api/collections/${collection}/records/${id}${query({ expand: args.expand })}`, args.data);
	},

	delete_record(ctx, args) {
		const collection = collectionOf(args, true);
		const id = idOf(args.id);
		api(ctx, 'DELETE', `/api/collections/${collection}/records/${id}`);
		return { deleted: id };
	}
};

// --- JSON-RPC ------------------------------------------------------------------

function rpcResult(id, result) {
	return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
	return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function callTool(ctx, params) {
	const name = params && params.name;
	if (!Object.prototype.hasOwnProperty.call(HANDLERS, name)) return null;
	const args = (params && params.arguments) || {};
	try {
		const data = HANDLERS[name](ctx, args);
		return { content: [{ type: 'text', text: JSON.stringify(data) }] };
	} catch (err) {
		if (!err || !err.toolError) {
			ctx.app.logger().error('MCP-Tool fehlgeschlagen', 'tool', name, 'fehler', String(err));
		}
		return { content: [{ type: 'text', text: (err && err.message) || String(err) }], isError: true };
	}
}

/** POST /api/mcp -- ein JSON-RPC-Request oder eine Notification. */
function handle(e) {
	// Fordert das Protokoll gegen DNS-Rebinding. Claude schickt keinen Origin;
	// kommt einer, muss es die eigene Seite sein.
	const origin = e.request.header.get('Origin');
	if (origin && origin.replace(/^https?:\/\//, '').replace(/\/.*$/, '') !== e.request.host) {
		return e.json(403, rpcError(null, -32600, 'Origin not allowed'));
	}

	let msg;
	try {
		msg = JSON.parse(toString(e.request.body, BODY_MAX));
	} catch {
		return e.json(400, rpcError(null, -32700, 'Parse error'));
	}
	// Batches gibt es seit Protokoll 2025-06-18 nicht mehr.
	if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
		return e.json(400, rpcError(null, -32600, 'Invalid Request'));
	}
	// Notifications und Antworten des Clients brauchen keine Antwort.
	if (msg.id === undefined || typeof msg.method !== 'string') {
		return e.noContent(202);
	}
	const id = msg.id;
	if (msg.jsonrpc !== '2.0' || (typeof id !== 'string' && typeof id !== 'number')) {
		return e.json(400, rpcError(null, -32600, 'Invalid Request'));
	}
	const version = e.request.header.get('MCP-Protocol-Version');
	if (version && PROTOCOL_VERSIONS.indexOf(version) < 0) {
		return e.json(400, rpcError(id, -32600, `Unsupported protocol version: ${version}`));
	}

	const ctx = {
		app: e.app,
		me: e.auth,
		token: e.request.header.get('Authorization'),
		base: ($os.getenv('MCP_API_URL') || 'http://127.0.0.1:8090').replace(/\/+$/, '')
	};
	const params = msg.params || {};

	switch (msg.method) {
		case 'initialize': {
			const wanted = params.protocolVersion;
			return e.json(
				200,
				rpcResult(id, {
					protocolVersion: PROTOCOL_VERSIONS.indexOf(wanted) > -1 ? wanted : LATEST,
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: 'einkaufsliste', title: 'Einkaufsliste', version: '1.0.0' },
					instructions: INSTRUCTIONS
				})
			);
		}
		case 'ping':
			return e.json(200, rpcResult(id, {}));
		case 'tools/list':
			return e.json(200, rpcResult(id, { tools: TOOLS }));
		case 'tools/call': {
			const result = callTool(ctx, params);
			if (!result) return e.json(200, rpcError(id, -32602, `Unknown tool: ${params.name}`));
			return e.json(200, rpcResult(id, result));
		}
		default:
			return e.json(200, rpcError(id, -32601, `Method not found: ${msg.method}`));
	}
}

module.exports = { handle };
