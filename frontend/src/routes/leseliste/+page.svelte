<script>
	import BookCheckIcon from '@lucide/svelte/icons/book-check';
	import ChevronLeftIcon from '@lucide/svelte/icons/chevron-left';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import XIcon from '@lucide/svelte/icons/x';
	import { auth } from '$lib/pocketbase.svelte.js';
	import {
		books,
		bookView,
		syncBooks,
		addBook,
		readIn,
		wishlist,
		yearsOf,
		currentYear,
		TITLE_MAX,
		AUTHOR_MAX
	} from '$lib/books.svelte.js';
	import StarRating from '$lib/StarRating.svelte';
	import BookSuggest from '$lib/BookSuggest.svelte';
	import { coverUrl, NO_META } from '$lib/book-search.js';
	import * as Alert from '$lib/components/ui/alert/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';

	$effect(() => {
		const userId = auth.user?.id;
		if (!auth.valid || !userId) return;
		return syncBooks(userId);
	});

	const read = $derived(readIn(books.items, bookView.year));
	const wishes = $derived(wishlist(books.items));
	const years = $derived(yearsOf(books.items));
	const average = $derived.by(() => {
		const rated = read.filter((b) => b.rating > 0);
		if (rated.length === 0) return '';
		const avg = rated.reduce((s, b) => s + b.rating, 0) / rated.length;
		return avg.toLocaleString('de-DE', { maximumFractionDigits: 1 });
	});

	// Schnelleingabe der Wunschliste: Titel + Autor genuegen.
	let wishTitle = $state('');
	let wishAuthor = $state('');
	let adding = $state(false);
	// Zusatzinfos aus einem gewaehlten Vorschlag; `wishPicked` blendet die
	// Vorschlaege aus, bis wieder getippt wird.
	let wishMeta = $state({ ...NO_META });
	let wishPicked = $state(false);

	function pickWish(r) {
		wishTitle = r.title;
		if (r.author) wishAuthor = r.author;
		wishMeta = { ol_key: r.ol_key, cover_id: r.cover_id, published: r.published, pages: r.pages };
		wishPicked = true;
	}

	// Wer nach einer Auswahl weitertippt, meint ein anderes Buch: die
	// Zusatzinfos sind im Schnelleintrag unsichtbar, also fallen sie weg, statt
	// still am naechsten Titel zu haengen. (Auf der Bearbeiten-Seite bleiben sie,
	// dort sieht man sie und kann sie per X entfernen.)
	function typedWish() {
		wishPicked = false;
		wishMeta = { ...NO_META };
	}

	async function submitWish(e) {
		e.preventDefault();
		if (!wishTitle.trim() || adding) return;
		adding = true;
		try {
			await addBook({ status: 'wunsch', title: wishTitle, author: wishAuthor, ...wishMeta });
			wishTitle = '';
			wishAuthor = '';
			wishMeta = { ...NO_META };
			wishPicked = false;
		} catch (err) {
			books.error = err?.message ?? 'Speichern fehlgeschlagen';
		} finally {
			adding = false;
		}
	}

	/** "2004 · 898 S." -- leere Teile fallen raus. */
	function infoOf(b) {
		return [b.published || '', b.pages ? `${b.pages} S.` : ''].filter(Boolean).join(' · ');
	}
</script>

{#snippet bookRow(b)}
	{@const src = coverUrl(b.cover_id)}
	{#if src}
		<img src={src} alt="" class="h-14 w-10 shrink-0 rounded-sm object-cover" loading="lazy" />
	{/if}
	<span class="flex min-w-0 flex-1 flex-col items-start gap-0.5">
		<span class="font-medium">{b.title}</span>
		{#if b.author || infoOf(b)}
			<span class="text-muted-foreground text-xs">
				{[b.author, infoOf(b)].filter(Boolean).join(' · ')}
			</span>
		{/if}
		{#if b.status === 'gelesen'}
			<StarRating value={b.rating} readonly />
			{#if b.comment}
				<span class="text-muted-foreground mt-1 line-clamp-3 text-sm whitespace-pre-line">
					{b.comment}
				</span>
			{/if}
		{/if}
	</span>
{/snippet}

<div class="bg-background border-b px-3 py-2.5">
	<div class="bg-muted grid grid-cols-2 gap-1 rounded-lg p-1" role="tablist">
		<Button
			variant={bookView.tab === 'gelesen' ? 'outline' : 'ghost'}
			class="h-11"
			role="tab"
			aria-selected={bookView.tab === 'gelesen'}
			onclick={() => (bookView.tab = 'gelesen')}
		>
			Gelesen
		</Button>
		<Button
			variant={bookView.tab === 'wunsch' ? 'outline' : 'ghost'}
			class="h-11"
			role="tab"
			aria-selected={bookView.tab === 'wunsch'}
			onclick={() => (bookView.tab = 'wunsch')}
		>
			Will ich lesen
			{#if wishes.length > 0}
				<span class="text-muted-foreground tabular-nums">{wishes.length}</span>
			{/if}
		</Button>
	</div>

	{#if bookView.tab === 'gelesen'}
		<div class="mt-2 flex items-center gap-1">
			<Button
				variant="ghost"
				size="icon"
				class="size-11"
				aria-label="Jahr davor"
				onclick={() => bookView.year--}
			>
				<ChevronLeftIcon class="size-4" />
			</Button>
			<div class="min-w-0 flex-1 text-center">
				<p class="font-semibold tabular-nums">{bookView.year}</p>
				<p class="text-muted-foreground text-xs">
					{read.length}
					{read.length === 1 ? 'Buch' : 'Bücher'}{#if average}&nbsp;· ⌀ {average} ★{/if}
				</p>
			</div>
			<Button
				variant="ghost"
				size="icon"
				class="size-11"
				aria-label="Jahr danach"
				disabled={bookView.year >= currentYear()}
				onclick={() => bookView.year++}
			>
				<ChevronRightIcon class="size-4" />
			</Button>
		</div>
		<Button size="lg" class="mt-2 h-11 w-full" href="/leseliste/neu">
			<PlusIcon class="size-4" />
			Gelesenes Buch eintragen
		</Button>
	{:else}
		<form class="mt-2 flex flex-col gap-2" onsubmit={submitWish}>
			<Input
				bind:value={wishTitle}
				oninput={typedWish}
				maxlength={TITLE_MAX}
				autocomplete="off"
				aria-label="Titel"
				placeholder="Titel – ab 3 Zeichen kommen Vorschläge"
				class="h-11"
			/>
			<BookSuggest query={wishTitle} hidden={wishPicked} onpick={pickWish} />
			<div class="flex gap-2">
				<Input
					bind:value={wishAuthor}
					maxlength={AUTHOR_MAX}
					autocomplete="off"
					aria-label="Autor"
					placeholder="Autor (optional)"
					class="h-11 flex-1"
				/>
				<Button type="submit" size="lg" class="h-11" disabled={!wishTitle.trim() || adding}>
					<PlusIcon class="size-4" />
					Merken
				</Button>
			</div>
		</form>
	{/if}
</div>

{#if books.error}
	<div class="px-3 pt-3">
		<Alert.Root variant="destructive">
			<Alert.Description>{books.error}</Alert.Description>
			<Alert.Action>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label="Meldung schließen"
					onclick={() => (books.error = null)}
				>
					<XIcon class="size-4" />
				</Button>
			</Alert.Action>
		</Alert.Root>
	</div>
{/if}

<main class="flex-1 px-3 pt-3 pb-8">
	{#if books.loading}
		<p class="text-muted-foreground py-12 text-center text-sm">Lade …</p>
	{:else if bookView.tab === 'gelesen'}
		{#if read.length === 0}
			<p class="text-muted-foreground py-12 text-center text-sm">
				{bookView.year === currentYear()
					? 'Dieses Jahr noch nichts eingetragen. 📚'
					: `${bookView.year} nichts eingetragen.`}
			</p>
		{:else}
			<ul class="surface divide-y">
				{#each read as book (book.id)}
					<li>
						<a
							href={`/leseliste/${book.id}`}
							class="hover:bg-muted/50 flex min-h-11 w-full items-start gap-3 px-3 py-3 text-left"
						>
							{@render bookRow(book)}
						</a>
					</li>
				{/each}
			</ul>
		{/if}
		{#if years.length > 1}
			<p class="text-muted-foreground mt-4 text-center text-xs">
				Einträge auch in {years.filter((y) => y !== bookView.year).join(', ')}
			</p>
		{/if}
	{:else if wishes.length === 0}
		<p class="text-muted-foreground py-12 text-center text-sm">
			Noch nichts vorgemerkt. Was willst du lesen?
		</p>
	{:else}
		<ul class="surface divide-y">
			{#each wishes as book (book.id)}
				<li class="flex items-center gap-1 pr-1">
					<a
						href={`/leseliste/${book.id}`}
						class="hover:bg-muted/50 flex min-h-11 min-w-0 flex-1 items-start gap-3 px-3 py-3 text-left"
					>
						{@render bookRow(book)}
					</a>
					<Button
						variant="ghost"
						size="icon"
						class="text-muted-foreground size-11 shrink-0"
						aria-label={`„${book.title}“ als gelesen eintragen`}
						href={`/leseliste/${book.id}?gelesen=1`}
					>
						<BookCheckIcon class="size-4" />
					</Button>
				</li>
			{/each}
		</ul>
	{/if}
</main>
