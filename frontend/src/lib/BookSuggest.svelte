<script>
	import { searchBooks, coverUrl, MIN_QUERY } from './book-search.js';

	/**
	 * Vorschlaege aus Open Library zum eingetippten Titel. Sucht 400 ms nach
	 * dem letzten Tastendruck; eine neue Eingabe bricht die laufende Anfrage ab.
	 * `hidden` setzt die Seite nach einer Auswahl, bis wieder getippt wird.
	 */
	let { query = '', hidden = false, onpick } = $props();

	let results = $state([]);
	let searching = $state(false);
	let failed = $state(false);

	$effect(() => {
		const q = query.trim();
		failed = false;
		// Alte Treffer bleiben beim Weitertippen stehen, bis die neue Antwort da ist.
		if (hidden || q.length < MIN_QUERY) {
			results = [];
			searching = false;
			return;
		}
		const ctrl = new AbortController();
		searching = true;
		const timer = setTimeout(() => {
			searchBooks(q, { signal: ctrl.signal })
				.then((list) => {
					results = list;
					searching = false;
				})
				.catch((err) => {
					if (err?.name === 'AbortError') return;
					failed = true;
					searching = false;
				});
		}, 400);
		return () => {
			clearTimeout(timer);
			ctrl.abort();
		};
	});
</script>

{#if !hidden && query.trim().length >= MIN_QUERY}
	<div class="surface overflow-hidden">
		{#if searching && results.length === 0}
			<p class="text-muted-foreground px-3 py-2 text-xs">Suche Vorschläge …</p>
		{:else if failed}
			<p class="text-muted-foreground px-3 py-2 text-xs">Keine Vorschläge (Suche nicht erreichbar).</p>
		{:else if results.length > 0}
			<ul class="max-h-64 divide-y overflow-y-auto" aria-label="Vorschläge">
				{#each results as r (r.ol_key || r.title)}
					{@const cover = coverUrl(r.cover_id)}
					<li>
						<button
							type="button"
							class="hover:bg-muted/50 flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left"
							onclick={() => onpick?.(r)}
						>
							{#if cover}
								<img src={cover} alt="" class="h-12 w-8 shrink-0 rounded-sm object-cover" loading="lazy" />
							{:else}
								<span class="bg-muted h-12 w-8 shrink-0 rounded-sm"></span>
							{/if}
							<span class="flex min-w-0 flex-col">
								<span class="line-clamp-2 text-sm font-medium">{r.title}</span>
								<span class="text-muted-foreground truncate text-xs">
									{[r.author, r.published || ''].filter(Boolean).join(' · ')}
								</span>
							</span>
						</button>
					</li>
				{/each}
			</ul>
		{:else if !searching}
			<p class="text-muted-foreground px-3 py-2 text-xs">Kein Treffer – einfach so eintragen.</p>
		{/if}
	</div>
{/if}
