<script>
	import { page } from '$app/state';
	import { goto, afterNavigate } from '$app/navigation';
	import { untrack } from 'svelte';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import AlertCircleIcon from '@lucide/svelte/icons/circle-alert';
	import XIcon from '@lucide/svelte/icons/x';
	import { auth } from '$lib/pocketbase.svelte.js';
	import {
		bookView,
		loadBook,
		addBook,
		updateBook,
		deleteBook,
		currentYear,
		TITLE_MAX,
		AUTHOR_MAX,
		COMMENT_MAX
	} from '$lib/books.svelte.js';
	import { coverUrl, NO_META } from '$lib/book-search.js';
	import StarRating from '$lib/StarRating.svelte';
	import BookSuggest from '$lib/BookSuggest.svelte';
	import * as Card from '$lib/components/ui/card/index.js';
	import * as Alert from '$lib/components/ui/alert/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Textarea } from '$lib/components/ui/textarea/index.js';

	// `/leseliste/neu` legt ein gelesenes Buch an, `/leseliste/<id>` bearbeitet,
	// `/leseliste/<id>?gelesen=1` traegt einen Wunsch als gelesen ein.
	const id = $derived(page.params.id);
	const isNew = $derived(id === 'neu');
	const finish = $derived(page.url.searchParams.get('gelesen') === '1');

	let book = $state(null);
	let loading = $state(true);
	let busy = $state(false);
	let error = $state('');
	let picked = $state(true);
	// Stand beim Laden: updateBook() aendert `book` schon vor der Antwort, die
	// Ueberschrift "Gelesen!" soll bis zum Verlassen stehen bleiben.
	let wasWish = $state(false);
	let form = $state(emptyForm(currentYear()));

	function emptyForm(year) {
		return { status: 'gelesen', title: '', author: '', year, rating: 0, comment: '', ...NO_META };
	}

	// Zurueck dorthin, wo man herkam: von der Liste per history.back() (dann
	// stimmt auch die Scrollposition), nach einem Deeplink auf die Liste.
	let cameFromList = false;
	afterNavigate(({ from }) => {
		cameFromList = from?.url.pathname === '/leseliste';
	});

	function leave() {
		if (cameFromList) history.back();
		else goto('/leseliste', { replaceState: true });
	}

	// Laden. Haengt allein an ID und `?gelesen` -- was der Ablauf schreibt
	// (`book`, `form`), liest er nicht (CLAUDE.md, $effect-Schleifen).
	$effect(() => {
		if (!auth.valid) return;
		const wanted = id;
		const toRead = finish;
		let cancelled = false;
		error = '';

		if (wanted === 'neu') {
			book = null;
			form = emptyForm(untrack(() => bookView.year));
			picked = false;
			loading = false;
			return;
		}

		loading = true;
		untrack(() => loadBook(wanted))
			.then((record) => {
				if (cancelled) return;
				book = record;
				wasWish = record.status === 'wunsch';
				form = {
					status: toRead || record.status === 'gelesen' ? 'gelesen' : 'wunsch',
					title: record.title ?? '',
					author: record.author ?? '',
					year: record.year || currentYear(),
					rating: record.rating ?? 0,
					comment: record.comment ?? '',
					ol_key: record.ol_key ?? '',
					cover_id: record.cover_id ?? 0,
					published: record.published ?? 0,
					pages: record.pages ?? 0
				};
				// Ein vorhandener Titel soll nicht gleich wieder Vorschlaege aufklappen.
				picked = true;
				loading = false;
			})
			.catch((err) => {
				if (cancelled) return;
				error =
					err?.status === 404
						? 'Dieses Buch gibt es nicht mehr.'
						: (err?.message ?? 'Laden fehlgeschlagen');
				loading = false;
			});

		return () => {
			cancelled = true;
		};
	});

	const heading = $derived(
		isNew
			? 'Gelesenes Buch eintragen'
			: wasWish && form.status === 'gelesen'
				? 'Gelesen!'
				: 'Buch bearbeiten'
	);

	const yearValid = $derived(
		form.status !== 'gelesen' ||
			(Number.isInteger(Number(form.year)) &&
				Number(form.year) >= 1900 &&
				Number(form.year) <= currentYear() + 1)
	);
	const valid = $derived(form.title.trim().length > 0 && yearValid);
	const hasMeta = $derived(Boolean(form.ol_key || form.cover_id || form.published || form.pages));

	function pick(r) {
		form.title = r.title;
		if (r.author) form.author = r.author;
		form.ol_key = r.ol_key;
		form.cover_id = r.cover_id;
		form.published = r.published;
		form.pages = r.pages;
		picked = true;
	}

	// Weitertippen sucht wieder; die Zusatzinfos bleiben sichtbar stehen und
	// lassen sich per X entfernen. Ein leeres Feld vergisst sie.
	function typed() {
		picked = false;
		if (!form.title.trim()) Object.assign(form, NO_META);
	}

	/** "2004 · 898 S." -- leere Teile fallen raus. */
	function info(b) {
		return [b.published || '', b.pages ? `${b.pages} S.` : ''].filter(Boolean).join(' · ');
	}

	async function save(e) {
		e.preventDefault();
		if (!valid || busy) return;
		busy = true;
		error = '';
		const data = { ...form, year: Number(form.year) };
		try {
			if (book) await updateBook(book, data);
			else await addBook(data);
			// Gelesen markiert oder neu eingetragen: die Liste zeigt danach, wo es steht.
			if (data.status === 'gelesen') {
				bookView.tab = 'gelesen';
				bookView.year = data.year;
			}
			leave();
		} catch (err) {
			error = err?.message ?? 'Speichern fehlgeschlagen';
			busy = false;
		}
	}

	async function remove() {
		if (!book || busy || !confirm(`„${book.title}“ löschen?`)) return;
		busy = true;
		error = '';
		try {
			await deleteBook(book);
			leave();
		} catch (err) {
			error = err?.message ?? 'Löschen fehlgeschlagen';
			busy = false;
		}
	}
</script>

<main class="flex flex-1 flex-col gap-4 px-3 py-4">
	<div>
		<Button variant="ghost" size="lg" class="text-muted-foreground -ml-2 h-11" onclick={leave}>
			<ArrowLeftIcon class="size-4" />
			Zurück
		</Button>
	</div>

	{#if loading}
		<p class="text-muted-foreground py-12 text-center text-sm">Lade …</p>
	{:else if !isNew && !book}
		<Alert.Root variant="destructive">
			<AlertCircleIcon />
			<Alert.Description>{error || 'Buch nicht gefunden.'}</Alert.Description>
		</Alert.Root>
	{:else}
		<Card.Root>
			<form class="flex flex-col gap-(--card-spacing)" onsubmit={save}>
				<Card.Header>
					<Card.Title>{heading}</Card.Title>
					<Card.Description>
						{form.status === 'gelesen'
							? 'Wie fandest du es?'
							: 'Steht auf deiner Liste „Will ich lesen".'}
					</Card.Description>
				</Card.Header>

				<Card.Content class="flex flex-col gap-6">
					<div class="grid gap-2">
						<Label for="book-title">Titel</Label>
						<Input
							id="book-title"
							bind:value={form.title}
							oninput={typed}
							maxlength={TITLE_MAX}
							autocomplete="off"
							placeholder="Ab 3 Zeichen kommen Vorschläge"
							class="h-11"
						/>
						<BookSuggest query={form.title} hidden={picked} onpick={pick} />
					</div>

					{#if hasMeta}
						{@const src = coverUrl(form.cover_id, 'M')}
						<div class="flex items-center gap-3">
							{#if src}
								<img src={src} alt="" class="h-24 w-16 shrink-0 rounded-sm object-cover" />
							{/if}
							<span class="text-muted-foreground min-w-0 flex-1 text-xs">
								{info(form) || 'Aus der Buchsuche'}
							</span>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								class="text-muted-foreground size-11 shrink-0"
								aria-label="Cover und Infos entfernen"
								onclick={() => Object.assign(form, NO_META)}
							>
								<XIcon class="size-4" />
							</Button>
						</div>
					{/if}

					<div class="grid gap-2">
						<Label for="book-author">Autor</Label>
						<Input
							id="book-author"
							bind:value={form.author}
							maxlength={AUTHOR_MAX}
							autocomplete="off"
							class="h-11"
						/>
					</div>

					{#if form.status === 'gelesen'}
						<div class="grid gap-2">
							<Label for="book-year">Gelesen im Jahr</Label>
							<Input
								id="book-year"
								type="number"
								inputmode="numeric"
								min="1900"
								max={currentYear() + 1}
								bind:value={form.year}
								class="h-11 w-32"
								aria-invalid={!yearValid}
							/>
						</div>
						<div class="grid gap-2">
							<span class="text-sm font-medium">Bewertung</span>
							<StarRating bind:value={form.rating} />
						</div>
						<div class="grid gap-2">
							<Label for="book-comment">Kommentar</Label>
							<Textarea
								id="book-comment"
								bind:value={form.comment}
								maxlength={COMMENT_MAX}
								rows={10}
								placeholder="Was bleibt hängen?"
								class="min-h-56"
							/>
							<p class="text-muted-foreground text-right text-xs tabular-nums">
								{form.comment.length} / {COMMENT_MAX}
							</p>
						</div>
					{/if}

					{#if error}
						<p class="text-destructive text-sm">{error}</p>
					{/if}
				</Card.Content>

				<Card.Footer class="flex flex-wrap gap-2">
					{#if book}
						<Button
							type="button"
							variant="ghost"
							class="text-destructive hover:text-destructive h-11"
							disabled={busy}
							onclick={remove}
						>
							Löschen
						</Button>
					{/if}
					<div class="ml-auto flex gap-2">
						<Button type="button" variant="outline" class="h-11" onclick={leave}>Abbrechen</Button>
						<Button type="submit" class="h-11" disabled={!valid || busy}>
							{busy ? 'Speichere …' : 'Speichern'}
						</Button>
					</div>
				</Card.Footer>
			</form>
		</Card.Root>
	{/if}
</main>
