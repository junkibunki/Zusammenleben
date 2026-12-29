import PocketBase from 'pocketbase';
import { tick } from 'svelte';
import { clearOfflineData, comeOnline, network } from './offline.svelte.js';

// Relative Basis-URL: in Produktion serviert derselbe PocketBase-Prozess
// API und Frontend; im Dev-Modus proxied Vite /api auf 127.0.0.1:8090.
export const pb = new PocketBase('/');

// Ab- und im selben Moment wieder anmelden (Neustart der Sync-Effekte) laesst die
// Subscription sonst taub zurueck: das SDK entfernt den Listener, sieht danach
// dieselbe Liste von Themen wie zuletzt gesendet und haengt ihn nicht wieder an.
// addAllSubscriptionListeners() raeumt vorher ab, doppelt kommt also nichts an.
const subscribe = pb.realtime.subscribe.bind(pb.realtime);
pb.realtime.subscribe = async (...args) => {
	const unsubscribe = await subscribe(...args);
	pb.realtime.addAllSubscriptionListeners();
	return unsubscribe;
};

// Solange der Server nicht erreichbar ist, zaehlt auch ein abgelaufenes Token als
// angemeldet: einloggen geht dann ohnehin nicht, und der gespeicherte Zettel soll
// trotzdem zu sehen sein. Geladen und gesendet wird damit nichts (die Sync-
// Funktionen pruefen `isValid`). Ist der Server erreichbar, gilt wieder das
// Ablaufdatum -- der Guard schickt zum Login; offline gesetzte Haken bleiben
// bis dahin liegen. `navigator.onLine` allein reicht nicht: bei einem Balken
// Empfang oder WLAN ohne Internet meldet es true. Darum fragt probeServer().
// null = noch unbekannt, dann zaehlt das Token vorerst.
let serverReachable = null;

function sessionUsable() {
	if (pb.authStore.isValid) return true;
	if (!pb.authStore.token || !pb.authStore.record) return false;
	const offline = typeof navigator !== 'undefined' && !navigator.onLine;
	return offline || serverReachable !== true;
}

let probeTimer = null;

/** Nur bei abgelaufenem Token: ist der Server erreichbar? Bis dahin alle 30 s. */
async function probeServer() {
	clearTimeout(probeTimer);
	if (pb.authStore.isValid || !pb.authStore.record) return;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 5000);
	try {
		const res = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
		serverReachable = res.ok;
	} catch {
		serverReachable = false;
	} finally {
		clearTimeout(timeout);
	}
	auth.valid = sessionUsable();
	if (!serverReachable) probeTimer = setTimeout(probeServer, 30000);
}

// Reaktive Spiegelung des authStore (das Token liegt via SDK im localStorage).
export const auth = $state({
	user: pb.authStore.record ?? null,
	valid: sessionUsable()
});

pb.authStore.onChange(() => {
	auth.user = pb.authStore.record ?? null;
	auth.valid = sessionUsable();
});

/**
 * Token verlaengern, solange es noch gilt -- sonst laeuft es nach der in
 * PocketBase eingestellten Dauer ab, auch bei taeglicher Nutzung. Ein 401 heisst:
 * das Token taugt nicht mehr (Passwort geaendert, Account geloescht).
 */
// Hoechstens einmal pro Stunde -- eine PWA bleibt oft tagelang im Hintergrund
// offen und kommt nur per `visibilitychange` wieder nach vorn.
const REFRESH_EVERY_MS = 60 * 60 * 1000;
let lastRefresh = 0;

function refreshSession() {
	if (!navigator.onLine) return;
	if (!pb.authStore.isValid) {
		probeServer();
		return;
	}
	if (Date.now() - lastRefresh < REFRESH_EVERY_MS) return;
	lastRefresh = Date.now();
	pb.collection('users')
		.authRefresh({ requestKey: 'auth-refresh' })
		.catch((err) => {
			if (err?.status === 401) pb.authStore.clear();
			// Sonst (Netz) beim naechsten Anlass nochmal.
			else lastRefresh = 0;
		});
}

if (typeof window !== 'undefined') {
	refreshSession();
	window.addEventListener('online', () => {
		auth.valid = sessionUsable();
		refreshSession();
	});
	window.addEventListener('offline', () => {
		auth.valid = sessionUsable();
	});
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState !== 'visible') return;
		// Laeuft das Token ab, waehrend die App offen ist, bemerkt das sonst niemand.
		auth.valid = sessionUsable();
		refreshSession();
	});
}

// --- Abgleich mit dem Server ---------------------------------------------------
// Realtime allein haelt eine Liste nicht aktuell: was waehrend einer Unterbrechung
// passiert (App im Hintergrund, Funkloch, PocketBase trennt nach 5 min Ruhe),
// liefert der Server nicht nach. Deshalb melden die Listen hier ihr Laden an, und
// es laeuft nach jedem Verbindungsaufbau, beim Zurueckkommen in die App und von
// Hand (SyncStatus.svelte).
const reloaders = new Set();

/**
 * `load` bei jedem Abgleich aufrufen; es liefert true, wenn der Stand vom Server
 * kam. Rueckgabewert ist das Abmelden.
 */
export function onResync(load) {
	reloaders.add(load);
	if (reloaders.size === 1) {
		// Feuert, sobald der Kanal steht und die Subscriptions beim Server sind.
		// Scheitert der Aufbau, bleibt die Anmeldung im SDK stehen; den naechsten
		// Versuch stossen die Listen selbst an (`network.reconnects`).
		pb.realtime.subscribe('PB_CONNECT', () => reloadAll()).catch(() => {});
	}
	return () => {
		reloaders.delete(load);
		if (reloaders.size === 0) pb.realtime.unsubscribe('PB_CONNECT').catch(() => {});
	};
}

async function reloadAll() {
	const results = await Promise.all([...reloaders].map((load) => load()));
	return results.length > 0 && results.every(Boolean);
}

/**
 * Den Realtime-Kanal neu aufbauen. Nach dem Aufwachen haelt der Browser eine tote
 * Verbindung oft noch fuer offen, und das SDK wartet dann ewig auf Events. Das
 * `error` loest denselben Weg aus wie ein echter Abriss: neu verbinden mit allen
 * Subscriptions. Nur bei stehendem Kanal -- einen *ersten* Aufbau braeche es ab.
 *
 * Und nicht, solange das SDK noch Subscriptions sendet: ein Abriss in dem Moment
 * loescht den Reconnect, den er selbst gerade geplant hat, und der Kanal bleibt tot.
 */
async function renewRealtime() {
	const rt = pb.realtime;
	reviveRealtime();
	const source = rt.eventSource;
	if (!rt.isConnected) return;
	if (rt.isProcessingPendingSubmits || rt.pendingSubmits.length) {
		// Reiht sich hinter das laufende Senden ein. Haengt es, nicht ewig warten.
		await Promise.race([
			rt.submitSubscriptions().catch(() => {}),
			new Promise((resolve) => setTimeout(resolve, 10000))
		]);
	}
	// Inzwischen schon ein neuer Kanal? Dann ist nichts mehr zu tun.
	if (rt.isConnected && rt.eventSource === source) source.dispatchEvent(new Event('error'));
}

/**
 * Hat das SDK aufgegeben (kein Kanal, kein Versuch geplant), obwohl noch jemand
 * zuhoert? Passiert auch ohne uns, wenn sein eigener 15-s-Timeout das Senden der
 * Subscriptions abbricht.
 */
function reviveRealtime() {
	const rt = pb.realtime;
	if (rt.eventSource || rt.reconnectAttempts > 0 || !rt.hasSubscriptionListeners()) return;
	rt.connect().catch(() => {});
}

/** Alles, was gerade angezeigt wird, neu vom Server holen. true, wenn es geklappt hat. */
export async function resync() {
	// Das `online`-Event geht verloren, wenn es kommt, waehrend das Handy schlaeft.
	if (navigator.onLine && !network.online) {
		comeOnline();
		// Die Sync-Effekte starten dadurch neu und melden ihr Laden neu an.
		await tick();
	}
	renewRealtime();
	return reloadAll();
}

// Kuerzer weg (Benachrichtigung angesehen) hat die Verbindung ueberlebt.
const RESYNC_AFTER_MS = 5000;
const REVIVE_EVERY_MS = 30000;
let hiddenAt = 0;

if (typeof window !== 'undefined') {
	window.addEventListener('online', renewRealtime);
	setInterval(() => {
		if (navigator.onLine && document.visibilityState === 'visible') reviveRealtime();
	}, REVIVE_EVERY_MS);
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden') hiddenAt = Date.now();
		else if (Date.now() - hiddenAt >= RESYNC_AFTER_MS) resync();
	});
}

// Bewusst abgemeldet? Dann fuehrt der Login nicht auf die letzte Seite zurueck
// (+layout.svelte, `next`) -- sonst landete die naechste Person am selben
// Geraet dort. Kein $state: liest nur der Guard, und nur im Moment des Wechsels.
export const session = { loggedOut: false };

export async function login(email, password) {
	await pb.collection('users').authWithPassword(email, password);
	session.loggedOut = false;
}

export async function logout() {
	// Erst das Push-Abo dieses Geraets abmelden -- danach fehlt das Token dafuer,
	// und der Server wuerde einem abgemeldeten Geraet weiter jede neue Zeile der
	// Liste anzeigen. Dynamisch importiert, damit kein Importzyklus entsteht
	// (push.svelte.js braucht `pb` von hier).
	try {
		const { unsubscribeThisDevice } = await import('./push.svelte.js');
		await unsubscribeThisDevice();
	} catch {
		// Abmelden darf daran nicht scheitern.
	}
	// Offline-Stand und noch nicht gesendete Haken gehoeren diesem Account.
	clearOfflineData(pb.authStore.record?.id);
	session.loggedOut = true;
	pb.authStore.clear();
}

/**
 * URL des Profilfotos, leer wenn keines gesetzt ist.
 * `size` muss eine in der Migration registrierte Thumb-Groesse sein, sonst
 * liefert PocketBase still das Originalbild aus.
 */
export function avatarUrl(user, size = '200x200') {
	if (!user?.avatar) return '';
	return pb.files.getURL(user, user.avatar, size ? { thumb: size } : {});
}

/**
 * Aendert Namen und/oder Profilfoto des angemeldeten Users.
 * `avatar`: eine `File` setzt ein neues Foto, `null` loescht das vorhandene,
 * `undefined` laesst es unangetastet.
 */
export async function updateProfile({ name, avatar } = {}) {
	const me = pb.authStore.record;
	if (!me) throw new Error('Nicht angemeldet');

	// FormData, weil der Upload sonst nicht mitgeht; "" loescht die Datei.
	const data = new FormData();
	if (name !== undefined) data.append('name', name);
	if (avatar instanceof File) data.append('avatar', avatar);
	else if (avatar === null) data.append('avatar', '');

	const record = await pb.collection('users').update(me.id, data);

	// Das SDK aktualisiert den authStore beim Update des eigenen Auth-Records
	// selbst mit; explizit gesetzt bleibt es davon unabhaengig nachvollziehbar.
	pb.authStore.save(pb.authStore.token, record);
	return record;
}

/**
 * Eigene Trainings im Feed zeigen (`users.training_public`). Gilt fuer neue
 * Beitraege; ausgeschaltet sind auch die vorhandenen fuer andere unsichtbar.
 */
export async function setTrainingPublic(value) {
	const me = pb.authStore.record;
	if (!me) throw new Error('Nicht angemeldet');
	const record = await pb.collection('users').update(me.id, { training_public: Boolean(value) });
	pb.authStore.save(pb.authStore.token, record);
}

/** Ob "Training" im Menue steht (`users.show_training`, Migration 1789650001). */
export async function setShowTraining(value) {
	const me = pb.authStore.record;
	if (!me) throw new Error('Nicht angemeldet');
	const record = await pb.collection('users').update(me.id, { show_training: Boolean(value) });
	pb.authStore.save(pb.authStore.token, record);
}

/** Pfade der Schnellleiste unten (`users.quick_nav`, Migration 1789995600). */
export async function setQuickNav(paths) {
	const me = pb.authStore.record;
	if (!me) throw new Error('Nicht angemeldet');
	const record = await pb.collection('users').update(me.id, { quick_nav: paths });
	pb.authStore.save(pb.authStore.token, record);
}

/** Im Menue ausgeblendete Pfade (`users.hidden_nav`, Migration 1791032400). */
export async function setHiddenNav(paths) {
	const me = pb.authStore.record;
	if (!me) throw new Error('Nicht angemeldet');
	const record = await pb.collection('users').update(me.id, { hidden_nav: paths });
	pb.authStore.save(pb.authStore.token, record);
}

/**
 * Laesst PocketBase die Mail "Passwort zuruecksetzen" an die eigene Adresse
 * schicken. Der Link darin fuehrt auf die Bestaetigungsseite von PocketBase.
 */
export async function requestPasswordReset() {
	const email = pb.authStore.record?.email;
	if (!email) throw new Error('Keine E-Mail-Adresse hinterlegt');
	await pb.collection('users').requestPasswordReset(email);
}
