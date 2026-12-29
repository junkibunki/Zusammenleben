// Offline-Stand im localStorage: der zuletzt geladene Zettel (samt Haushalten
// und Kategorien) und die Abhak-Aenderungen, die noch nicht beim Server sind.
// Die App-Huelle selbst cacht der Service Worker -- ohne ihn startet die PWA
// offline gar nicht erst.

const PREFIX = 'einkauf.offline.';

/** Gespeicherten Wert lesen; null, wenn keiner da oder der Speicher gesperrt ist. */
export function readCache(key) {
	try {
		const raw = localStorage.getItem(PREFIX + key);
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
}

/**
 * Wert speichern; false, wenn das scheitert (voll, privat, gesperrt) -- dann
 * fehlt eben der Offline-Stand.
 */
export function writeCache(key, value) {
	try {
		localStorage.setItem(PREFIX + key, JSON.stringify(value));
		return true;
	} catch {
		return false;
	}
}

/**
 * Beim Abmelden: der naechste Account am Geraet soll den Zettel nicht offline sehen.
 * Wartende Ausgaben *anderer* Accounts bleiben liegen (deren Sitzung ist nur
 * abgelaufen) -- vor dem Verlust gewarnt wurde nur `userId`.
 */
export function clearOfflineData(userId) {
	try {
		const others = Object.entries(readCache('expenses-pending') ?? {}).filter(
			([, entry]) => entry.user !== userId
		);
		for (const key of Object.keys(localStorage)) {
			if (key.startsWith(PREFIX)) localStorage.removeItem(key);
		}
		if (others.length) writeCache('expenses-pending', Object.fromEntries(others));
	} catch {
		// nichts zu loeschen
	}
}

/**
 * Kam die Anfrage gar nicht beim Server an? Das SDK meldet einen gescheiterten
 * `fetch` als ClientResponseError mit Status 0. Ein Abbruch (Auto-Cancel des
 * SDK) hat ebenfalls Status 0, ist aber kein Netzproblem.
 */
export function isNetworkError(err) {
	return err?.status === 0 && !err?.isAbort;
}

/** Abbruch (eigener Timeout), Netz weg, 5xx, 429: spaeter nochmal versuchen. */
export function isTransient(err) {
	const status = err?.status ?? 0;
	return isNetworkError(err) || Boolean(err?.isAbort) || status >= 500 || status === 429;
}

// Ohne Netz haengt ein fetch bei "einem Balken" minutenlang -- und nach dem
// Aufwachen des Handys oft fuer immer. Danach gilt das Laden als gescheitert.
export const LOAD_TIMEOUT_MS = 20000;

/** Bricht einen Request nach `ms` ab. Braucht `requestKey: null`, sonst ersetzt das SDK das Signal. */
export function timeoutSignal(ms) {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), ms);
	return controller.signal;
}

/** Text fuer das, was offline nicht geht (alles ausser dem Zettel selbst). */
export const OFFLINE_MESSAGE = 'Keine Verbindung. Das geht erst wieder mit Netz.';

// `reconnects` zaehlt die Neustarts. Die Sync-Effekte lesen ihn und starten
// dadurch neu: Laden, Realtime anmelden, Warteschlange senden. Noetig, weil das
// SDK einen Realtime-Kanal, dessen *erster* Verbindungsversuch scheitert, nicht
// von selbst wieder aufbaut.
// `reachable`: false, solange der letzte Versuch am Netz scheiterte -- auch wenn
// der Browser `onLine` meldet (ein Balken Empfang, WLAN ohne Internet).
export const network = $state({
	online: typeof navigator === 'undefined' ? true : navigator.onLine,
	reachable: true,
	reconnects: 0
});

const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 60000;
let retryDelay = RETRY_MIN_MS;
let retryTimer = null;

/**
 * Ein Laden oder Anmelden scheiterte am Netz: als "nicht erreichbar" markieren
 * und nach wachsendem Abstand alles neu starten. Mehrfache Meldungen ergeben
 * einen Versuch. Offline wartet das auf das `online`-Event.
 */
export function reportNetworkTrouble() {
	network.reachable = false;
	if (retryTimer || !navigator.onLine) return;
	retryTimer = setTimeout(() => {
		retryTimer = null;
		network.reconnects++;
	}, retryDelay);
	retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

/**
 * Ein Request ist durchgekommen. Ein geplanter Neustart bleibt stehen, und der
 * Abstand waechst weiter: klappt das Laden, aber nie der Realtime-Kanal, liefe
 * sonst alle 5 s ein komplettes Neuladen. Zurueckgesetzt wird beim `online`.
 */
export function reportNetworkOk() {
	network.reachable = true;
}

/** Wieder online: alles neu starten, ohne den Wiederholungs-Timer abzuwarten. */
export function comeOnline() {
	network.online = true;
	retryDelay = RETRY_MIN_MS;
	clearTimeout(retryTimer);
	retryTimer = null;
	network.reconnects++;
}

if (typeof window !== 'undefined') {
	window.addEventListener('online', comeOnline);
	window.addEventListener('offline', () => {
		network.online = false;
		network.reachable = false;
	});
}
