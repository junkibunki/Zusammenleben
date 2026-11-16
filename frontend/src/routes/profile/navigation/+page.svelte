<script>
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import AlertCircleIcon from '@lucide/svelte/icons/circle-alert';
	import GlobeIcon from '@lucide/svelte/icons/globe';
	import { auth, setShowTraining, setHiddenNav, setQuickNav } from '$lib/pocketbase.svelte.js';
	import {
		navLinks,
		optionalLinks,
		hiddenPaths,
		quickPaths,
		QUICK_MAX
	} from '$lib/nav-links.svelte.js';
	import * as Card from '$lib/components/ui/card/index.js';
	import * as Alert from '$lib/components/ui/alert/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Checkbox } from '$lib/components/ui/checkbox/index.js';

	// Profil -> Navigation: welche Seiten im Menue stehen und welche davon in
	// der Schnellleiste unten. Jede Aenderung wird sofort gespeichert; scheitert
	// sie, springt der Haken zurueck.

	// --- Menue ---

	// Training laeuft ueber `users.show_training` (daran haengen Erinnerungen und
	// Freigaben), die uebrigen Seiten ueber `users.hidden_nav`.
	const optional = $derived(optionalLinks());
	let hidden = $state(hiddenPaths());
	let showTraining = $state(Boolean(auth.user?.show_training));
	let menuBusy = $state(false);
	let menuError = $state('');

	function visible(href) {
		return href === '/training' ? showTraining : !hidden.includes(href);
	}

	async function toggleVisible(href, value) {
		menuBusy = true;
		menuError = '';
		const before = { hidden, showTraining };
		try {
			if (href === '/training') {
				showTraining = value;
				await setShowTraining(value);
			} else {
				hidden = value ? hidden.filter((p) => p !== href) : [...hidden, href];
				await setHiddenNav(hidden);
			}
		} catch (err) {
			hidden = before.hidden;
			showTraining = before.showTraining;
			menuError = err?.message ?? 'Speichern fehlgeschlagen';
		} finally {
			menuBusy = false;
		}
	}

	// Training aus, Feed aber noch oeffentlich: die Freigabe liegt im Training
	// und waere ohne Menuepunkt sonst nicht mehr zu finden.
	const stillPublic = $derived(!showTraining && Boolean(auth.user?.training_public));

	// --- Schnellleiste ---

	// `quick` kann Pfade enthalten, die gerade nicht im Menue stehen
	// (ausgeblendet) -- gezaehlt und gespeichert wird nur `chosen`.
	const links = $derived(navLinks());
	let quick = $state(quickPaths());
	const chosen = $derived(
		links
			.map((l) => l.href)
			.filter((href) => quick.includes(href))
			.slice(0, QUICK_MAX)
	);
	let quickBusy = $state(false);
	let quickError = $state('');

	async function toggleQuick(href, value) {
		const next = value ? [...chosen, href] : chosen.filter((p) => p !== href);
		if (next.length > QUICK_MAX) return;
		const before = quick;
		quick = next;
		quickBusy = true;
		quickError = '';
		try {
			await setQuickNav(next);
		} catch (err) {
			quick = before;
			quickError = err?.message ?? 'Speichern fehlgeschlagen';
		} finally {
			quickBusy = false;
		}
	}
</script>

<main class="flex flex-1 flex-col gap-4 px-3 py-4">
	<div>
		<Button href="/profile" variant="ghost" class="text-muted-foreground -ml-2 h-11">
			<ArrowLeftIcon class="size-4" />
			Profil
		</Button>
	</div>

	<Card.Root>
		<Card.Header>
			<Card.Title>Menü</Card.Title>
			<Card.Description>
				Diese Seiten kannst du im Menü ein- oder ausblenden. Alles andere steht immer drin.
			</Card.Description>
		</Card.Header>

		<Card.Content class="flex flex-col gap-1">
			{#each optional as link (link.href)}
				{@const id = `menu-${link.href.replaceAll('/', '')}`}
				<div class="flex min-h-11 items-center gap-3">
					<Checkbox
						{id}
						bind:checked={() => visible(link.href), (v) => toggleVisible(link.href, v)}
						disabled={menuBusy}
					/>
					<Label for={id} class="flex flex-1 items-center gap-2 py-3">
						<link.icon class="text-muted-foreground size-4" />
						{link.label}
					</Label>
				</div>
				{#if link.href === '/training'}
					<p class="text-muted-foreground mb-2 text-sm">
						Dein eigener Trainingsplan mit Erinnerung an den Trainingstagen. Ausgeblendet kommen
						auch keine Erinnerungen.
					</p>
				{/if}
			{/each}

			{#if stillPublic}
				<Alert.Root class="mt-2">
					<GlobeIcon />
					<Alert.Description>
						<span>
							Deine Trainings sind im Feed weiter für alle sichtbar.
							<a href="/training/feed/sichtbarkeit" class="underline underline-offset-4">Ändern</a>
						</span>
					</Alert.Description>
				</Alert.Root>
			{/if}

			{#if menuError}
				<Alert.Root variant="destructive" class="mt-2">
					<AlertCircleIcon />
					<Alert.Description>{menuError}</Alert.Description>
				</Alert.Root>
			{/if}
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Schnellleiste</Card.Title>
			<Card.Description>
				Bis zu {QUICK_MAX} Seiten in der Leiste unten. Ohne Auswahl verschwindet sie; das Menü
				oben enthält weiter alles.
			</Card.Description>
		</Card.Header>

		<Card.Content class="flex flex-col gap-1">
			{#each links as link (link.href)}
				{@const on = chosen.includes(link.href)}
				{@const id = `quick-${link.href.replaceAll('/', '') || 'start'}`}
				<div class="flex min-h-11 items-center gap-3">
					<Checkbox
						{id}
						bind:checked={() => on, (v) => toggleQuick(link.href, v)}
						disabled={quickBusy || (!on && chosen.length >= QUICK_MAX)}
					/>
					<Label for={id} class="flex flex-1 items-center gap-2 py-3">
						<link.icon class="text-muted-foreground size-4" />
						{link.label}
					</Label>
				</div>
			{/each}
			<p class="text-muted-foreground text-sm">{chosen.length} von {QUICK_MAX} gewählt.</p>

			{#if quickError}
				<Alert.Root variant="destructive" class="mt-3">
					<AlertCircleIcon />
					<Alert.Description>{quickError}</Alert.Description>
				</Alert.Root>
			{/if}
		</Card.Content>
	</Card.Root>
</main>
