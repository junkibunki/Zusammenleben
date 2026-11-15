<script>
	import BookCheckIcon from '@lucide/svelte/icons/book-check';
	import ChevronLeftIcon from '@lucide/svelte/icons/chevron-left';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import XIcon from '@lucide/svelte/icons/x';
	import { auth } from '$lib/pocketbase.svelte.js';
	import {
		books,
		syncBooks,
		addBook,
		updateBook,
		deleteBook,
		readIn,
		wishlist,
		yearsOf,
		currentYear,
		TITLE_MAX,
		AUTHOR_MAX,
		COMMENT_MAX
	} from '$lib/books.svelte.js';
	import StarRating from '$lib/StarRating.svelte';
	import BookSuggest from '$lib/BookSuggest.svelte';
	import { coverUrl, NO_META } from '$lib/book-search.js';
	import * as AlertDialog from '$lib/components/ui/alert-dialog/index.js';
	import * as Alert from '$lib/components/ui/alert/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Textarea } from '$lib/components/ui/textarea/index.js';

	$effect(() => {
		const userId = auth.user?.id;
		if (!auth.valid || !userId) return;
		return syncBooks(userId);
	});

	/** "gelesen" oder "wunsch" -- welche der beiden Listen gerade sichtbar ist. */
	let tab = $state('gelesen');
	let year = $state(currentYear());

	const read = $derived(readIn(books.items, year));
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

	/** Nur die Zusatzinfos eines Vorschlags (Titel/Autor setzt der Aufrufer). */
	function metaOf(r) {
		return { ol_key: r.ol_key, cover_id: r.cover_id, published: r.published, pages: r.pages };
	}

	function pickWish(r) {
		wishTitle = r.title;
		if (r.author) wishAuthor = r.author;
		wishMeta = metaOf(r);
		wishPicked = true;
	}

	// Wer nach einer Auswahl weitertippt, meint ein anderes Buch: die
	// Zusatzinfos sind im Schnelleintrag unsichtbar, also fallen sie weg, statt
	// still am naechsten Titel zu haengen. (Im Dialog bleiben sie, dort sieht
	// man sie und kann sie per X entfernen.)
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

	// Dialog zum Anlegen, Bearbeiten und "gelesen"-Markieren. `book` leer = neu.
	let dialogOpen = $state(false);
	let saving = $state(false);
	let dialogError = $state('');
	let form = $state({
		book: null,
		status: 'gelesen',
		title: '',
		author: '',
		year: currentYear(),
		rating: 0,
		comment: '',
		...NO_META
	});
	// Wie `wishPicked`: Vorschlaege erst nach dem naechsten Tastendruck.
	let formPicked = $state(false);

	function openNew() {
		form = {
			book: null,
			status: 'gelesen',
			title: '',
			author: '',
			year,
			rating: 0,
			comment: '',
			...NO_META
		};
		formPicked = false;
		dialogError = '';
		dialogOpen = true;
	}

	function pickForm(r) {
		form.title = r.title;
		if (r.author) form.author = r.author;
		Object.assign(form, metaOf(r));
		formPicked = true;
	}

	function typedForm() {
		formPicked = false;
		if (!form.title.trim()) Object.assign(form, NO_META);
	}

	/** Bearbeiten; mit `finish` wird ein Wunsch zum gelesenen Buch im laufenden Jahr. */
	function openEdit(book, finish = false) {
		const toRead = finish || book.status === 'gelesen';
		form = {
			book,
			status: toRead ? 'gelesen' : 'wunsch',
			title: book.title,
			author: book.author ?? '',
			year: book.year || currentYear(),
			rating: book.rating ?? 0,
			comment: book.comment ?? '',
			ol_key: book.ol_key ?? '',
			cover_id: book.cover_id ?? 0,
			published: book.published ?? 0,
			pages: book.pages ?? 0
		};
		// Ein vorhandener Titel soll nicht gleich wieder Vorschlaege aufklappen.
		formPicked = true;
		dialogError = '';
		dialogOpen = true;
	}

	const dialogTitle = $derived(
		!form.book
			? 'Gelesenes Buch eintragen'
			: form.book.status === 'wunsch' && form.status === 'gelesen'
				? 'Gelesen!'
				: 'Buch bearbeiten'
	);

	const yearValid = $derived(
		form.status !== 'gelesen' ||
			(Number.isInteger(Number(form.year)) &&
				Number(form.year) >= 1900 &&
				Number(form.year) <= currentYear() + 1)
	);
	const formValid = $derived(form.title.trim().length > 0 && yearValid);

	async function save(e) {
		e.preventDefault();
		if (!formValid || saving) return;
		saving = true;
		dialogError = '';
		const data = {
			status: form.status,
			title: form.title,
			author: form.author,
			year: Number(form.year),
			rating: form.rating,
			comment: form.comment,
			ol_key: form.ol_key,
			cover_id: form.cover_id,
			published: form.published,
			pages: form.pages
		};
		try {
			if (form.book) await updateBook(form.book, data);
			else await addBook(data);
			dialogOpen = false;
			// Gelesen markiert oder neu eingetragen: dorthin springen, wo es jetzt steht.
			if (data.status === 'gelesen') {
				tab = 'gelesen';
				year = data.year;
			}
		} catch (err) {
			dialogError = err?.message ?? 'Speichern fehlgeschlagen';
		} finally {
			saving = false;
		}
	}

	function remove() {
		const book = form.book;
		if (!book || !confirm(`„${book.title}“ löschen?`)) return;
		dialogOpen = false;
		deleteBook(book);
	}

	/** "2004 · 898 S." -- leere Teile fallen raus. */
	function infoOf(b) {
		return [b.published || '', b.pages ? `${b.pages} S.` : ''].filter(Boolean).join(' · ');
	}
</script>

{#snippet cover(b)}
	{@const src = coverUrl(b.cover_id)}
	{#if src}
		<img src={src} alt="" class="h-14 w-10 shrink-0 rounded-sm object-cover" loading="lazy" />
	{/if}
{/snippet}

{#snippet bookText(b)}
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
				<span class="text-muted-foreground mt-1 text-sm whitespace-pre-line">{b.comment}</span>
			{/if}
		{/if}
	</span>
{/snippet}

<div class="bg-background border-b px-3 py-2.5">
	<div class="bg-muted grid grid-cols-2 gap-1 rounded-lg p-1" role="tablist">
		<Button
			variant={tab === 'gelesen' ? 'outline' : 'ghost'}
			class="h-11"
			role="tab"
			aria-selected={tab === 'gelesen'}
			onclick={() => (tab = 'gelesen')}
		>
			Gelesen
		</Button>
		<Button
			variant={tab === 'wunsch' ? 'outline' : 'ghost'}
			class="h-11"
			role="tab"
			aria-selected={tab === 'wunsch'}
			onclick={() => (tab = 'wunsch')}
		>
			Will ich lesen
			{#if wishes.length > 0}
				<span class="text-muted-foreground tabular-nums">{wishes.length}</span>
			{/if}
		</Button>
	</div>

	{#if tab === 'gelesen'}
		<div class="mt-2 flex items-center gap-1">
			<Button
				variant="ghost"
				size="icon"
				class="size-11"
				aria-label="Jahr davor"
				onclick={() => year--}
			>
				<ChevronLeftIcon class="size-4" />
			</Button>
			<div class="min-w-0 flex-1 text-center">
				<p class="font-semibold tabular-nums">{year}</p>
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
				disabled={year >= currentYear()}
				onclick={() => year++}
			>
				<ChevronRightIcon class="size-4" />
			</Button>
		</div>
		<Button size="lg" class="mt-2 h-11 w-full" onclick={openNew}>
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
	{:else if tab === 'gelesen'}
		{#if read.length === 0}
			<p class="text-muted-foreground py-12 text-center text-sm">
				{year === currentYear()
					? 'Dieses Jahr noch nichts eingetragen. 📚'
					: `${year} nichts eingetragen.`}
			</p>
		{:else}
			<ul class="surface divide-y">
				{#each read as book (book.id)}
					<li>
						<button
							type="button"
							class="hover:bg-muted/50 flex min-h-11 w-full items-start gap-3 px-3 py-3 text-left"
							onclick={() => openEdit(book)}
						>
							{@render cover(book)}
							{@render bookText(book)}
						</button>
					</li>
				{/each}
			</ul>
			{#if years.length > 1}
				<p class="text-muted-foreground mt-4 text-center text-xs">
					Einträge in {years.filter((y) => y !== year).join(', ')}
				</p>
			{/if}
		{/if}
	{:else if wishes.length === 0}
		<p class="text-muted-foreground py-12 text-center text-sm">
			Noch nichts vorgemerkt. Was willst du lesen?
		</p>
	{:else}
		<ul class="surface divide-y">
			{#each wishes as book (book.id)}
				<li class="flex items-center gap-1 pr-1">
					<button
						type="button"
						class="hover:bg-muted/50 flex min-h-11 min-w-0 flex-1 items-start gap-3 px-3 py-3 text-left"
						onclick={() => openEdit(book)}
					>
						{@render cover(book)}
						{@render bookText(book)}
					</button>
					<Button
						variant="ghost"
						size="icon"
						class="text-muted-foreground size-11 shrink-0"
						aria-label={`„${book.title}“ als gelesen eintragen`}
						onclick={() => openEdit(book, true)}
					>
						<BookCheckIcon class="size-4" />
					</Button>
				</li>
			{/each}
		</ul>
	{/if}
</main>

<AlertDialog.Root bind:open={dialogOpen}>
	<AlertDialog.Content>
		<form class="flex flex-col gap-4" onsubmit={save}>
			<AlertDialog.Header>
				<AlertDialog.Title>{dialogTitle}</AlertDialog.Title>
				{#if form.status === 'gelesen'}
					<AlertDialog.Description>Wie fandest du es?</AlertDialog.Description>
				{:else}
					<AlertDialog.Description>Steht auf deiner Liste „Will ich lesen".</AlertDialog.Description>
				{/if}
			</AlertDialog.Header>

			<div class="flex flex-col gap-1.5">
				<Label for="book-title">Titel</Label>
				<Input
					id="book-title"
					bind:value={form.title}
					oninput={typedForm}
					maxlength={TITLE_MAX}
					autocomplete="off"
					class="h-11"
				/>
				<BookSuggest query={form.title} hidden={formPicked} onpick={pickForm} />
			</div>
			{#if form.ol_key || form.cover_id || form.published || form.pages}
				<div class="flex items-center gap-3">
					{@render cover(form)}
					<span class="text-muted-foreground min-w-0 flex-1 text-xs">
						{infoOf(form) || 'Aus der Buchsuche'}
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
			<div class="flex flex-col gap-1.5">
				<Label for="book-author">Autor</Label>
				<Input id="book-author" bind:value={form.author} maxlength={AUTHOR_MAX} class="h-11" />
			</div>

			{#if form.status === 'gelesen'}
				<div class="flex flex-col gap-1.5">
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
				<div class="flex flex-col gap-1.5">
					<span class="text-sm font-medium">Bewertung</span>
					<StarRating bind:value={form.rating} />
				</div>
				<div class="flex flex-col gap-1.5">
					<Label for="book-comment">Kommentar</Label>
					<Textarea
						id="book-comment"
						bind:value={form.comment}
						maxlength={COMMENT_MAX}
						rows={3}
						placeholder="Was bleibt hängen?"
					/>
				</div>
			{/if}

			{#if dialogError}
				<p class="text-destructive text-sm">{dialogError}</p>
			{/if}

			<AlertDialog.Footer>
				{#if form.book}
					<Button type="button" variant="ghost" class="text-destructive h-11 sm:mr-auto" onclick={remove}>
						Löschen
					</Button>
				{/if}
				<AlertDialog.Cancel type="button" class="h-11">Abbrechen</AlertDialog.Cancel>
				<Button type="submit" class="h-11" disabled={!formValid || saving}>
					{saving ? 'Speichere …' : 'Speichern'}
				</Button>
			</AlertDialog.Footer>
		</form>
	</AlertDialog.Content>
</AlertDialog.Root>
