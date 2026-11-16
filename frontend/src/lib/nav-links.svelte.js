import ShoppingCartIcon from '@lucide/svelte/icons/shopping-cart';
import CarIcon from '@lucide/svelte/icons/car';
import LightbulbIcon from '@lucide/svelte/icons/lightbulb';
import EuroIcon from '@lucide/svelte/icons/euro';
import GiftIcon from '@lucide/svelte/icons/gift';
import PartyPopperIcon from '@lucide/svelte/icons/party-popper';
import DumbbellIcon from '@lucide/svelte/icons/dumbbell';
import BookOpenIcon from '@lucide/svelte/icons/book-open';
import UsersIcon from '@lucide/svelte/icons/users';
import UserIcon from '@lucide/svelte/icons/user';
import { auth } from './pocketbase.svelte.js';
import { carName } from './households.svelte.js';

/** So viele Seiten passen in die Schnellleiste unten. */
export const QUICK_MAX = 3;
/** Auswahl, solange jemand die Schnellleiste nie eingestellt hat (`quick_nav = null`). */
export const QUICK_DEFAULT = ['/', '/ausgaben'];

/**
 * Seiten, die sich unter Profil -> Navigation ausblenden lassen
 * (`users.hidden_nav`). Training gehoert auch dazu, laeuft aber ueber
 * `users.show_training` -- daran haengen serverseitig Erinnerungen und Freigaben.
 */
export const OPTIONAL_PATHS = ['/gundula', '/ideen', '/leseliste'];

/**
 * Die Seiten des Menues. `label` steht im Menue, `title` in der Topbar --
 * die Startseite heisst dort nach ihrem Inhalt, oben aber weiter nach der
 * App; die Schnellleiste zeigt dieselben `label` wie das Menue. Das Auto heisst in
 * jedem Haushalt anders (`households.car_name`). Ausgeblendete Seiten
 * (`hiddenPaths()`) und "Training" ohne `users.show_training` fehlen.
 *
 * Liest `auth` und den aktiven Haushalt, ist also aus einem `$derived`
 * heraus reaktiv.
 */
export function navLinks() {
	const hidden = hiddenPaths();
	const showTraining = Boolean(auth.user?.show_training);
	return allLinks().filter((l) =>
		l.href === '/training' ? showTraining : !hidden.includes(l.href)
	);
}

/** Die ein- und ausblendbaren Seiten, in Menue-Reihenfolge, Training eingeschlossen. */
export function optionalLinks() {
	return allLinks().filter((l) => l.href === '/training' || OPTIONAL_PATHS.includes(l.href));
}

/** Ausgeblendete Pfade; nur solche aus `OPTIONAL_PATHS` zaehlen. */
export function hiddenPaths() {
	const raw = auth.user?.hidden_nav;
	return Array.isArray(raw) ? raw.filter((p) => OPTIONAL_PATHS.includes(p)) : [];
}

export function allLinks() {
	const car = carName();
	return [
		{ href: '/', label: 'Einkaufszettel', title: 'Einkaufsliste', icon: ShoppingCartIcon },
		{ href: '/ausgaben', label: 'Ich habe bezahlt', title: 'Ausgaben', icon: EuroIcon },
		{ href: '/gundula', label: `Wo ist ${car}`, title: `Wo ist ${car}`, icon: CarIcon },
		{
			href: '/ideen',
			label: 'Neue Ideen für den grünen Freund',
			title: 'Ideen für den grünen Freund',
			icon: LightbulbIcon
		},
		{ href: '/wuensche', label: 'Wünsch dir was', title: 'Wünsch dir was', icon: GiftIcon },
		{
			href: '/zusammen',
			label: 'Müssen wir mal machen',
			title: 'Müssen wir mal machen',
			icon: PartyPopperIcon
		},
		{ href: '/leseliste', label: 'Leseliste', title: 'Leseliste', icon: BookOpenIcon },
		{ href: '/training', label: 'Training', title: 'Training', icon: DumbbellIcon },
		{ href: '/residents', label: 'Bewohner', title: 'Bewohner', icon: UsersIcon },
		{ href: '/profile', label: 'Profil', title: 'Profil', icon: UserIcon }
	];
}

/**
 * Gewaehlte Pfade der Schnellleiste (`users.quick_nav`, Migration
 * 1789995600). `null` = nie eingestellt -> Vorgabe. Was nicht (mehr) im Menue
 * steht -- etwa "Training" nach dem Ausschalten --, faellt still heraus.
 */
export function quickPaths() {
	const raw = auth.user?.quick_nav;
	const chosen = Array.isArray(raw) ? raw : QUICK_DEFAULT;
	return chosen.filter((p) => typeof p === 'string');
}

/** Die Links der Schnellleiste, in Menue-Reihenfolge und hoechstens `QUICK_MAX`. */
export function quickLinks() {
	const chosen = quickPaths();
	return navLinks()
		.filter((l) => chosen.includes(l.href))
		.slice(0, QUICK_MAX);
}
