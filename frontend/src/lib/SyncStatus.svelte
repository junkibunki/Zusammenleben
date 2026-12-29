<script>
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import { resync } from '$lib/pocketbase.svelte.js';
	import { network } from '$lib/offline.svelte.js';
	import { formatWhen } from '$lib/items.svelte.js';

	// Wie alt ist die Liste, und von Hand abgleichen: Tipp auf die Zeile oder am
	// Seitenanfang nach unten ziehen. `onrefresh` fuer das, was die Seite selbst laedt.
	let { syncedAt, onrefresh, class: className = '' } = $props();

	const LOCK = 10; // px, ab hier steht fest, ob es ein Ziehen ist
	const TRIGGER = 56; // px, ab hier laedt das Loslassen
	const MAX = 80;
	// So lange dreht es sich mindestens -- sonst sieht man nicht, dass etwas geschah.
	const MIN_BUSY_MS = 500;

	let busy = $state(false);
	let failed = $state(false);
	let pull = $state(0);
	let pulled = $state(false); // das laufende Laden kam vom Ziehen
	let start = null; // { x, y, active } waehrend einer Geste

	// "heute" stimmt am naechsten Tag nicht mehr: beim Zurueckkommen neu rechnen.
	let shown = $state(0);
	const when = $derived.by(() => {
		shown;
		return formatWhen(syncedAt);
	});

	const text = $derived.by(() => {
		if (busy) return 'Aktualisiere …';
		const state = !network.online
			? 'Offline'
			: !network.reachable
				? 'Keine Verbindung'
				: failed
					? 'Nicht aktualisiert'
					: '';
		if (state) return when ? `${state} · Stand ${when}` : state;
		return when ? `Aktualisiert ${when}` : 'Aktualisieren';
	});

	async function refresh() {
		if (busy) return;
		busy = true;
		const before = syncedAt;
		onrefresh?.();
		const [ok] = await Promise.all([
			resync().catch(() => false),
			new Promise((resolve) => setTimeout(resolve, MIN_BUSY_MS))
		]);
		// Ein Neustart der Sync-Effekte kann dieses Laden abgeloest haben: entscheidend
		// ist, ob die Liste einen neuen Stand hat.
		failed = !ok && syncedAt === before;
		busy = false;
		pulled = false;
	}

	// Kam der Stand inzwischen von allein (Realtime neu verbunden), ist es behoben.
	$effect(() => {
		syncedAt;
		failed = false;
	});

	function touchstart(e) {
		start = null;
		pull = 0;
		if (busy || e.touches.length !== 1 || window.scrollY > 0) return;
		// Menue, Dialog oder Auswahl offen: das Ziehen gilt nicht der Seite.
		if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"]')) return;
		start = { x: e.touches[0].clientX, y: e.touches[0].clientY, active: false };
	}

	function touchmove(e) {
		if (!start) return;
		const dx = e.touches[0].clientX - start.x;
		const dy = e.touches[0].clientY - start.y;
		if (!start.active) {
			if (Math.abs(dx) < LOCK && Math.abs(dy) < LOCK) return;
			if (dy <= 0 || Math.abs(dx) > dy) {
				start = null; // Scrollen oder eine Zeile wischen
				return;
			}
			start.active = true;
		}
		if (e.touches.length !== 1 || window.scrollY > 0) {
			cancel();
			return;
		}
		pull = Math.max(0, Math.min(MAX, (dy - LOCK) * 0.5));
	}

	function touchend() {
		const go = pull >= TRIGGER;
		cancel();
		if (!go) return;
		pulled = true;
		refresh();
	}

	function cancel() {
		start = null;
		pull = 0;
	}
</script>

<svelte:window ontouchstart={touchstart} ontouchmove={touchmove} ontouchend={touchend} ontouchcancel={cancel} />
<svelte:document onvisibilitychange={() => shown++} />

{#if pull > 0 || (busy && pulled)}
	{@const y = pull > 0 ? pull : TRIGGER}
	<div
		class="bg-card text-primary pointer-events-none fixed top-(--header-h) left-1/2 z-20 -ml-5 flex size-10 items-center justify-center rounded-full border shadow-md"
		style:transform="translateY({y - 44}px)"
		style:opacity={Math.min(1, y / TRIGGER)}
		aria-hidden="true"
	>
		<RefreshCwIcon
			class={['size-5', busy && 'motion-safe:animate-spin']}
			style={busy ? '' : `transform: rotate(${y * 4}deg)`}
		/>
	</div>
{/if}

<div class={['flex justify-end', className]}>
	<button
		type="button"
		class="text-muted-foreground focus-visible:ring-ring/50 flex h-11 items-center gap-1.5 rounded-md px-1 text-xs tabular-nums outline-none focus-visible:ring-[3px]"
		title="Jetzt aktualisieren"
		onclick={refresh}
	>
		<span class="sr-only">Jetzt aktualisieren. </span>
		<span role="status">{text}</span>
		<RefreshCwIcon class={['size-3.5', busy && 'motion-safe:animate-spin']} aria-hidden="true" />
	</button>
</div>
