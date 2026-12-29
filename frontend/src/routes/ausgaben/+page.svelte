<script>
	import { onMount, untrack } from 'svelte';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import XIcon from '@lucide/svelte/icons/x';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import { auth, avatarUrl } from '$lib/pocketbase.svelte.js';
	import { households, listMembers, cachedMembers } from '$lib/households.svelte.js';
	import { userLabel, formatWhen } from '$lib/items.svelte.js';
	import {
		expenses,
		syncExpenses,
		addExpense,
		deleteExpense,
		settleDebt,
		newExpenseId,
		splitShares,
		computeSettlement,
		countsIn,
		formatEuro,
		parseAmount,
		TITLE_MAX,
		AMOUNT_MAX_CENTS,
		MEMBERS_MAX
	} from '$lib/expenses.svelte.js';
	import * as AlertDialog from '$lib/components/ui/alert-dialog/index.js';
	import * as Alert from '$lib/components/ui/alert/index.js';
	import * as Avatar from '$lib/components/ui/avatar/index.js';
	import { enter, leave } from '$lib/motion.js';
	import { network } from '$lib/offline.svelte.js';
	import SyncStatus from '$lib/SyncStatus.svelte';
	import * as Card from '$lib/components/ui/card/index.js';
	import * as Select from '$lib/components/ui/select/index.js';
	import * as Sheet from '$lib/components/ui/sheet/index.js';
	import { Badge } from '$lib/components/ui/badge/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Checkbox } from '$lib/components/ui/checkbox/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';

	let users = $state([]);
	// Auch die ehemaligen: im Offline-Stand der Ausgaben stehen nur IDs.
	let everyone = $state([]);
	let usersFor = ''; // Haushalt, zu dem `users` gehoert; kein $state, nur Steuerung
	let usersStale = false; // stehen da nur die vom Geraet?
	// Wer hier mal Mitglied war und es nicht mehr ist -- nur denen gegenueber
	// darf man selbst eintragen, dass sie ihre Schuld beglichen haben.
	let formerIds = $state([]);
	let usersLoading = $state(true);
	let usersFailed = $state(false); // getrennt von `error`: die Meldung ist wegklickbar
	let attempt = $state(0); // erhoeht der "Erneut laden"-Knopf, startet den Effekt neu

	let title = $state('');
	let amount = $state('');
	let payer = $state(''); // leer heisst "ich", siehe `paidBy`
	let picked = $state([]); // User-IDs, auf die geteilt wird
	let posting = $state(false);

	// Die ID des Eintrags steht schon fest, bevor er gespeichert wird: sie
	// entscheidet in `splitShares`, wer den Restcent traegt. Ohne sie zeigte die
	// Vorschau unten eine andere Aufteilung als hinterher die Liste.
	let draftId = $state(newExpenseId());

	let pending = $state(null); // die Ausgabe, ueber die der Dialog entscheidet
	let confirmOpen = $state(false);

	// Aufklappzustand der drei Blocks, alle zu. Bewusst *nicht* im localStorage
	// wie die Warengruppen der Liste (`collapse.svelte.js`): dort ist das Zuklappen
	// eine Entscheidung fuer den ganzen Einkauf, hier gilt sie fuer einen Eintrag.
	let payerOpen = $state(false);
	let splitOpen = $state(false);
	let debtsOpen = $state(false);

	// Schuldenuebersicht, geoeffnet ueber den eigenen Saldo.
	let mineOpen = $state(false);
	// IDs der Gegenseite (Glaeubiger oder, beim "Erhalten", Schuldner), deren
	// Ausgleich gerade gespeichert wird. Pro Paar gibt es nur eine Richtung,
	// die beiden Faelle kommen sich also nicht in die Quere.
	let settling = $state([]);
	let settleError = $state(null);
	// Gegenseite -> Record-ID des noch nicht bestaetigten Ausgleichs. Kein
	// $state: steuert nur, welche ID der naechste Versuch nimmt.
	const settleIds = new Map();

	// Als $derived, nicht direkt gelesen: beim Neustart nach einem Funkloch setzt
	// syncHouseholds() die ID kurz leer und wieder gleich. Ein Effekt daran liefe
	// neu und setzte die gewaehlte Aufteilung des Entwurfs auf "alle" zurueck.
	const household = $derived(households.activeId);

	onMount(() => (expenses.error = null));

	// Laden + Realtime-Subscription; Teardown beim Verlassen der Seite. Wieder
	// online (`network.reconnects`): neu laden und neu anmelden.
	$effect(() => {
		network.reconnects;
		if (!auth.valid || !household) return;
		return syncExpenses(household);
	});

	// Die Bewohner kommen aus den Mitgliedschaften, nicht aus den Ausgaben:
	// geteilt wird auf alle, die *jetzt* zum Haushalt gehoeren -- ein Gast, dessen
	// Zeit abgelaufen ist, steht nur noch in den Ausgaben, an denen er beteiligt
	// war. Der Effekt liest bewusst nichts von dem, was sein eigener Rueckweg
	// schreibt (siehe CLAUDE.md).
	$effect(() => {
		attempt;
		if (!auth.valid || !household) return;
		let cancelled = false;
		usersFailed = false;
		// Erst die vom Geraet: ohne Netz soll das Formular trotzdem gehen, und bei
		// schlechtem nicht auf den Timeout warten.
		untrack(() => {
			if (usersFor !== household) {
				usersFor = household;
				users = [];
				picked = [];
				payer = '';
				showMembers(cachedMembers(household));
			}
			usersLoading = users.length === 0;
		});
		usersStale = false;

		listMembers(household)
			.then((all) => {
				// Leer kommt nur mit abgelaufenem Token; dann gilt der alte Stand.
				if (cancelled) return;
				if (all.length) showMembers(all);
				else usersStale = true;
			})
			.catch(() => {
				if (cancelled) return;
				usersFailed = users.length === 0;
				usersStale = true;
			})
			.finally(() => {
				if (!cancelled) usersLoading = false;
			});

		return () => (cancelled = true);
	});

	function showMembers(all) {
		const records = all.filter((u) => u.membership.active);
		const ids = records.map((u) => u.id);
		// Vorauswahl: alle. Eine von Hand geaenderte Auswahl bleibt; nur wer nicht
		// mehr dabei ist, faellt heraus.
		const untouched = picked.length === users.length;
		picked = untouched ? ids : picked.filter((id) => ids.includes(id));
		if (payer && !ids.includes(payer)) payer = '';
		users = records;
		everyone = all;
		formerIds = all.filter((u) => !u.membership.active).map((u) => u.id);
	}

	// Scheiterten die Bewohner am Netz, beim Wiederverbinden nochmal versuchen.
	function retryUsers() {
		if (usersFailed || usersStale) attempt++;
	}
	$effect(() => {
		network.reconnects;
		untrack(retryUsers);
	});

	// Nach Anzeigenamen sortiert, wie auf der Bewohner-Seite.
	const residents = $derived(
		[...users].sort((a, b) => userLabel(a).localeCompare(userLabel(b), 'de'))
	);

	/**
	 * Namen und Fotos zu allen IDs, die auf der Seite vorkommen. Die
	 * Bewohnerliste allein genuegt nicht: scheitert `listMembers()`, stehen die
	 * Namen nur noch in den expands der Ausgaben -- die Auswertung soll dann
	 * trotzdem lesbar bleiben. Ein *geloeschter* Account hinterlaesst dagegen
	 * auch kein expand mehr; fuer den greift der Fallback in `nameOf`.
	 */
	const people = $derived.by(() => {
		const map = new Map();
		for (const u of users) map.set(u.id, u);
		const names = new Map(everyone.map((u) => [u.id, u]));
		for (const e of expenses.items) {
			// `created_by` gehoert dazu: `metaFor` zeigt den Namen an, wenn der
			// Eintragende nicht der Zahler war.
			const involved = [e.expand?.paid_by, e.expand?.created_by, ...(e.expand?.shared_with ?? [])];
			for (const u of involved) if (u && !map.has(u.id)) map.set(u.id, u);
			// Ohne expand (Offline-Stand, wartender Eintrag): die IDs nachschlagen.
			for (const id of [e.paid_by, e.created_by, ...(e.shared_with ?? [])]) {
				if (!map.has(id) && names.has(id)) map.set(id, names.get(id));
			}
		}
		return map;
	});

	/** Anzeigename zu einer ID; "" nur, wenn gar keine ID da ist. */
	function nameOf(id) {
		if (!id) return '';
		// userLabel() gibt fuer einen unbekannten Record "" zurueck -- eine Zeile
		// mit Betrag und ohne Namen waere hier nicht zu deuten.
		return userLabel(people.get(id)) || 'Jemand';
	}

	// Ein Single-Select von bits-ui laesst sich abwaehlen (docs/pitfalls/
	// designsystem.md) -- der Wert wird deshalb an *einer* Stelle normalisiert.
	const paidBy = $derived(payer || auth.user?.id || '');
	const amountCents = $derived(parseAmount(amount));

	// Ausgabe oder Erstattung -- das Vorzeichen steht nur an *einer* Stelle: im
	// Text des Betragsfeldes. Der Umschalter schreibt es dorthin und liest es von
	// dort zurueck; ein eigener Zustand daneben koennte dem Feld widersprechen,
	// und bei Geld ist genau das die unangenehmste Sorte falsch.
	//
	// Gelesen wird der rohe Text, nicht `amountCents`: bei leerem oder halb
	// getipptem Feld gibt es noch keine Zahl, die Auswahl soll aber schon stehen.
	//
	// Gelesen wird er dabei genau so, wie `parseAmount` ihn sieht -- also ohne
	// Leerraum und Euro-Zeichen. Sonst steht bei einer Eingabe wie "€-5" auf dem
	// Knopf "Ausgabe", waehrend eine Erstattung gespeichert wird.
	const bare = $derived(amount.replace(/[\s€]/g, ''));

	/** Die vier Striche, die `parseAmount` als Vorzeichen durchgehen laesst. */
	const SIGN = /^[-−–—]/;

	const negative = $derived(SIGN.test(bare));

	/** Steht im Feld ausser dem Vorzeichen ueberhaupt etwas? */
	const amountTyped = $derived(bare.replace(SIGN, '') !== '');

	function setSign(neg) {
		const body = bare.replace(SIGN, '');
		amount = neg ? `-${body}` : body;
	}

	/** Die erlaubte Spanne als Text -- bei einer Erstattung liegt sie im Minus. */
	const amountRange = $derived(
		negative
			? `${formatEuro(-AMOUNT_MAX_CENTS)} und ${formatEuro(-1)}`
			: `${formatEuro(1)} und ${formatEuro(AMOUNT_MAX_CENTS)}`
	);

	const valid = $derived(
		title.trim().length > 0 &&
			amountCents !== null &&
			paidBy !== '' &&
			picked.length > 0 &&
			picked.length <= MEMBERS_MAX
	);

	// Vorschau der Aufteilung, waehrend getippt wird -- mit derselben ID, die der
	// Eintrag hinterher hat, also mit derselben Verteilung des Restcents.
	const preview = $derived(splitShares(amountCents ?? 0, picked, draftId));

	// Zahler und einziger Teilnehmer dieselbe Person: erlaubt (eine Ausgabe nur
	// fuer sich), zaehlt aber in keinem Saldo mit -- das soll vorher dastehen und
	// nicht hinterher auffallen.
	const onlyPayer = $derived(picked.length === 1 && picked[0] === paidBy);

	function togglePicked(id) {
		const i = picked.indexOf(id);
		if (i > -1) picked.splice(i, 1);
		else picked.push(id);
	}

	async function submit(e) {
		e.preventDefault();
		if (!valid || posting) return;

		posting = true;
		try {
			const { mismatch } = await addExpense({
				id: draftId,
				title,
				amountCents,
				paidBy,
				sharedWith: picked
			});
			// Nur Bezeichnung und Betrag zuruecksetzen: Zahler und Aufteilung sind
			// beim naechsten Einkauf meist wieder dieselben.
			title = '';
			amount = '';
			draftId = newExpenseId();

			// Die Ausgabe lag schon mit anderen Werten auf dem Server: gespeichert
			// ist der erste Versuch, nicht der zweite. Das muss dastehen -- der
			// Eintrag ist jetzt in der Liste und sieht nach dem aus, was gerade
			// abgeschickt wurde.
			if (mismatch) {
				expenses.error =
					'Diese Ausgabe war bereits gespeichert — mit den zuerst abgeschickten Werten. ' +
					'Deine Änderung ist nicht angekommen: bitte den Eintrag löschen und neu eintragen.';
			}
		} catch (err) {
			// Den Entwurf stehen lassen -- er ist mehr als ein Feld. Die ID bleibt
			// auch stehen: ein zweiter Versuch soll denselben Eintrag treffen.
			expenses.error = err?.userFacing
				? err.message
				: 'Die Ausgabe konnte nicht eingetragen werden.';
		} finally {
			posting = false;
		}
	}

	// Wartende Eintraege dieses Haushalts; abgelehnte brauchen eine Reaktion.
	const unsentCount = $derived(expenses.items.filter((e) => e.unsent && !e.sendError).length);
	const rejected = $derived(expenses.items.filter((e) => e.unsent && e.sendError));

	function askDelete(expense) {
		pending = expense;
		confirmOpen = true;
	}

	function confirmDelete() {
		const expense = pending;
		if (!expense) return;
		// `AlertDialog.Action` schliesst nicht von allein, sobald ein eigenes
		// onclick daran haengt (docs/pitfalls/designsystem.md).
		confirmOpen = false;
		deleteExpense(expense);
	}

	// Ein Durchlauf fuer beide Anzeigen -- sie koennen sich damit nicht
	// widersprechen (und die Rechnung laeuft nicht zweimal).
	// Vom Server Abgelehntes zaehlt nicht mit: das kennt sonst niemand, und eine
	// Schuld daraus liesse sich hier trotzdem begleichen.
	const settlement = $derived(computeSettlement(expenses.items.filter((e) => !e.sendError)));

	// Alle Bewohner erscheinen, auch mit Saldo 0 -- "ausgeglichen" ist eine
	// Aussage, eine fehlende Zeile waere keine. Groesstes Guthaben zuerst.
	const saldi = $derived(
		[...new Set([...residents.map((u) => u.id), ...people.keys()])]
			.map((id) => ({ id, cents: settlement.balances.get(id) ?? 0 }))
			.sort((a, b) => b.cents - a.cents || nameOf(a.id).localeCompare(nameOf(b.id), 'de'))
	);

	// Die eigenen Paarschulden aus demselben Schuldbuch wie Salden und "Wer wem
	// was" -- die Summe beider Listen ist also genau der eigene Saldo.
	const myDebts = $derived(settlement.debts.filter((d) => d.from === auth.user?.id));
	const owedToMe = $derived(settlement.debts.filter((d) => d.to === auth.user?.id));

	function openMine() {
		settleError = null;
		mineOpen = true;
	}

	// Eigene Schuld begleichen -- oder, bei einem ehemaligen Mitglied, eintragen,
	// dass es seine Schuld bei mir beglichen hat.
	async function settle(debt) {
		const other = debt.from === auth.user?.id ? debt.to : debt.from;
		if (settling.includes(other)) return;
		settling.push(other);
		settleError = null;
		// Die ID ueberlebt einen Fehlschlag: ging nur die Antwort verloren, trifft
		// der naechste Tipp denselben Eintrag statt einen zweiten Ausgleich.
		const id = settleIds.get(other) ?? newExpenseId();
		settleIds.set(other, id);
		try {
			// Der Betrag ist der, der gerade dasteht -- genau den hat man angetippt.
			const { mismatch } = await settleDebt({
				...debt,
				id,
				toName: nameOf(debt.to),
				otherName: nameOf(other)
			});
			settleIds.delete(other);
			// Lag unter der ID schon ein Ausgleich mit anderem Betrag: der zaehlt,
			// die Uebersicht zeigt, was danach noch offen ist.
			if (mismatch) settleError = 'Ein früherer Ausgleich war schon gespeichert — bitte den Restbetrag prüfen.';
		} catch (err) {
			settleError = err?.userFacing ? err.message : 'Der Ausgleich konnte nicht eingetragen werden.';
		} finally {
			const i = settling.indexOf(other);
			if (i > -1) settling.splice(i, 1);
		}
	}

	/** "bezahlt von Anna · heute 19:41" -- plus den Eintragenden, falls das ein anderer war. */
	function metaFor(expense) {
		const parts = [];
		const who = nameOf(expense.paid_by);
		// Bei einer Erstattung ist dieselbe Person nicht der Zahler, sondern der
		// Empfaenger -- "bezahlt von" waere hier die Richtung, in die das Geld
		// gerade *nicht* geflossen ist.
		if (who) parts.push(`${expense.amount_cents < 0 ? 'erhalten von' : 'bezahlt von'} ${who}`);

		const by = expense.created_by;
		if (by && by !== expense.paid_by) parts.push(`eingetragen von ${nameOf(by)}`);

		const when = formatWhen(expense.created);
		if (when) parts.push(when);
		return parts.join(' · ');
	}
</script>

<!-- Ueberschrift und Schalter in einem, wie die Warengruppen auf der Liste: fuer
     Screenreader eine Gliederungsebene, fuer den Daumen eine 44px hohe Flaeche.
     Die 44px bleiben (docs/pitfalls/designsystem.md), die Schrift ist bewusst
     kleiner als die echten Labels darueber -- das hier sind Nebenschalter, keine
     Felder. `summary` steht rechts und traegt den Zustand, den das Zuklappen
     verdeckt; der Wert ist dabei kraeftiger als seine Beschriftung. -->
{#snippet sectionToggle(label, summary, open, toggle)}
	<h2>
		<button
			type="button"
			class="focus-visible:ring-ring/50 flex h-11 w-full items-center gap-1.5 rounded-md text-left text-xs outline-none focus-visible:ring-[3px]"
			aria-expanded={open}
			onclick={toggle}
		>
			{#if open}
				<ChevronDownIcon class="text-muted-foreground size-3.5 shrink-0" />
			{:else}
				<ChevronRightIcon class="text-muted-foreground size-3.5 shrink-0" />
			{/if}
			<span class="text-muted-foreground shrink-0 font-medium">{label}</span>
			<span class="min-w-0 flex-1 truncate text-right">{summary}</span>
		</button>
	</h2>
{/snippet}

<!-- Nur die Faelle, in denen etwas nicht stimmt. Die reine Zahl der Teilnehmer
     stand hier auch schon -- sie steht aber ohnehin rechts am Schalter, und
     zweimal dasselbe kostet nur Platz. -->
{#snippet splitWarning()}
	{#if picked.length === 0}
		<p class="text-muted-foreground px-1 text-xs">
			Niemand ausgewählt — mindestens eine Person muss mitzahlen.
		</p>
	{:else if picked.length > MEMBERS_MAX}
		<p class="text-muted-foreground px-1 text-xs">
			Höchstens {MEMBERS_MAX} Personen können mitzahlen.
		</p>
	{:else if onlyPayer}
		<p class="text-muted-foreground px-1 text-xs">
			Nur {negative ? 'der Empfänger' : 'der Zahler'} ausgewählt — der Eintrag verschiebt keinen
			Saldo.
		</p>
	{/if}
{/snippet}

{#snippet saldoRow(row, label, photo, mine)}
	<Avatar.Root class="shrink-0">
		{#if photo}
			<Avatar.Image src={photo} alt="" />
		{/if}
		<Avatar.Fallback class="text-xs">
			{label.charAt(0).toUpperCase()}
		</Avatar.Fallback>
	</Avatar.Root>
	<div class="flex min-w-0 flex-1 items-center gap-2">
		<span class="truncate">{label}</span>
		{#if mine}
			<Badge variant="secondary" class="shrink-0">du</Badge>
		{/if}
	</div>
	<!-- Das Vorzeichen steht als Wort da, nicht nur als Farbe. Rot fuer
	     Schulden kommt dazu (`destructive` ist ein Palettenwert), ein
	     Gegenstueck fuer Guthaben nicht: Gruen waere im neutralen
	     Designsystem der einzige Fremdfarbwert. -->
	{#if row.cents > 0}
		<span class="shrink-0 text-sm font-medium tabular-nums">
			bekommt {formatEuro(row.cents)}
		</span>
	{:else if row.cents < 0}
		<span class="text-destructive shrink-0 text-sm font-medium tabular-nums">
			schuldet {formatEuro(-row.cents)}
		</span>
	{:else}
		<span class="text-muted-foreground shrink-0 text-sm">ausgeglichen</span>
	{/if}
	{#if mine}
		<ChevronRightIcon class="text-muted-foreground size-4 shrink-0" />
	{/if}
{/snippet}

<main class="flex flex-1 flex-col gap-4 px-3 pb-4">
	<SyncStatus syncedAt={expenses.syncedAt} onrefresh={retryUsers} class="-mb-4" />
	{#if unsentCount > 0 && (!network.online || !network.reachable)}
		<p class="text-muted-foreground text-center text-xs" role="status">
			{unsentCount === 1
				? '1 Ausgabe ist auf diesem Gerät gespeichert und wird gesendet, sobald wieder Netz da ist.'
				: `${unsentCount} Ausgaben sind auf diesem Gerät gespeichert und werden gesendet, sobald wieder Netz da ist.`}
		</p>
	{/if}
	{#if rejected.length > 0}
		<Alert.Root variant="destructive">
			<Alert.Description>
				Nicht gespeichert: {rejected.map((e) => `„${e.title}“ (${e.sendError})`).join(', ')}.
				Bitte unten löschen und neu eintragen.
			</Alert.Description>
		</Alert.Root>
	{/if}
	{#if expenses.error}
		<Alert.Root variant="destructive">
			<Alert.Description>{expenses.error}</Alert.Description>
			<Alert.Action>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label="Meldung schließen"
					onclick={() => (expenses.error = null)}
				>
					<XIcon class="size-4" />
				</Button>
			</Alert.Action>
		</Alert.Root>
	{/if}

	<!-- ------------------------------------------------------ Neue Ausgabe -->
	<Card.Root>
		<form class="flex flex-col gap-(--card-spacing)" onsubmit={submit}>
			<Card.Header>
				<Card.Title>{negative ? 'Neue Erstattung' : 'Neue Ausgabe'}</Card.Title>
			</Card.Header>

			<!-- `gap-4` statt `gap-6`: die beiden Klappschalter darunter sind je 44px
			     hoch und bringen damit schon genug Luft mit. -->
			<Card.Content class="flex flex-col gap-4">
				<div class="grid gap-2">
					<Label for="expense-title">Bezeichnung</Label>
					<Input
						id="expense-title"
						type="text"
						bind:value={title}
						maxlength={TITLE_MAX}
						autocomplete="off"
						placeholder="z.B. Großeinkauf Rewe"
						class="h-11"
					/>
				</div>

				<div class="grid gap-2">
					<Label for="expense-amount">Betrag</Label>

					<!-- Das Vorzeichen als Schalter statt als Taste: `inputmode="decimal"`
					     bietet auf Android kein Minus an, und ein zweites Eingabefeld nur
					     fuer die Richtung waere mehr Bedienung als diese zwei Knoepfe.
					     Geschrieben wird es trotzdem ins Textfeld -- ein dort getipptes
					     "-" schaltet hier also mit um, ohne dass es dafuer Code braucht. -->
					<div class="grid grid-cols-2 gap-2" role="group" aria-label="Art des Eintrags">
						<Button
							type="button"
							variant={negative ? 'outline' : 'default'}
							size="lg"
							class="h-11"
							aria-pressed={!negative}
							onclick={() => setSign(false)}
						>
							Ausgabe
						</Button>
						<Button
							type="button"
							variant={negative ? 'default' : 'outline'}
							size="lg"
							class="h-11"
							aria-pressed={negative}
							onclick={() => setSign(true)}
						>
							Erstattung
						</Button>
					</div>

					<div class="flex items-center gap-2">
						<Input
							id="expense-amount"
							type="text"
							inputmode="decimal"
							bind:value={amount}
							autocomplete="off"
							placeholder="0,00"
							class="h-11 flex-1"
							aria-describedby="expense-amount-hint"
						/>
						<span class="text-muted-foreground shrink-0 text-sm">€</span>
					</div>
					<p id="expense-amount-hint" class="text-muted-foreground text-xs">
						<!-- `amountTyped`, nicht `amount !== ''`: nach einem Tipp auf
						     "Erstattung" steht im leeren Feld nur das Minus, und daraus
						     eine Fehlermeldung zu machen waere eine Ruege fuers Umschalten. -->
						{#if amountTyped && amountCents === null}
							Bitte einen Betrag zwischen {amountRange} eintragen.
						{:else if negative}
							Erstattung: Das Geld ist zurückgekommen und wird auf die Ausgewählten verteilt.
						{:else}
							Komma oder Punkt, beides geht.
						{/if}
					</p>
				</div>

				<!-- Beide Blocks starten zugeklappt: der Normalfall ist "alle zahlen,
				     ich habe ausgelegt", und dafuer genuegen Bezeichnung und Betrag.
				     Der Schalter zeigt zugeklappt, was gilt -- sonst muesste man
				     aufklappen, nur um zu sehen, wer zahlt und wer mitzahlt.
				     Die beiden liegen in *einem* Container ohne Zwischenraum: zugeklappt
				     sind sie zwei Zeilen, die zusammengehoeren, und jeder Abstand hier
				     wirkt doppelt, weil die Schalter selbst schon 44px hoch sind. -->
				<div class="flex flex-col">
					<div>
						{@render sectionToggle(
							negative ? 'Bekommen von' : 'Bezahlt von',
							nameOf(paidBy) || 'niemand',
							payerOpen,
							() => (payerOpen = !payerOpen)
						)}

						{#if payerOpen}
							<!-- Der Trigger traegt schon ein aria-label, das Label waere eine
							     zweite Beschriftung derselben Sache. -->
							<div class="grid gap-2 pt-1 pb-3">
								<Select.Root type="single" bind:value={payer}>
									<Select.Trigger
										id="expense-payer"
										class="h-11 w-full data-[size=default]:h-11"
										aria-label={negative ? 'Bekommen von' : 'Bezahlt von'}
									>
										{nameOf(paidBy) ||
											(negative ? 'Wer hat das Geld bekommen?' : 'Wer hat bezahlt?')}
									</Select.Trigger>
									<Select.Content>
										{#each residents as user (user.id)}
											{@const label = userLabel(user)}
											<Select.Item value={user.id} {label}>{label}</Select.Item>
										{/each}
									</Select.Content>
								</Select.Root>
								<p class="text-muted-foreground px-1 text-xs">
									{#if negative}
										Diese Person hat das Geld erhalten und gibt es an die anderen ab.
									{:else}
										Diese Person bekommt das Geld von den anderen zurück.
									{/if}
								</p>
							</div>
						{/if}
					</div>

					<div class="grid gap-2">
						{@render sectionToggle(
							'Aufteilen auf',
							picked.length === 1 ? '1 Person' : `${picked.length} Personen`,
							splitOpen,
							() => (splitOpen = !splitOpen)
						)}

						{#if splitOpen}
							<div class="grid gap-2 pt-1 pb-3">
								<div class="flex items-center justify-end gap-1">
									<Button
										type="button"
										variant="ghost"
										size="sm"
										class="h-11"
										onclick={() => (picked = residents.map((u) => u.id))}
									>
										Alle
									</Button>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										class="h-11"
										onclick={() => (picked = [])}
									>
										Keine
									</Button>
								</div>

								{#if usersLoading}
									<p class="text-muted-foreground py-2 text-sm">Lade …</p>
								{:else if usersFailed}
									<div class="flex flex-col items-start gap-2 py-2">
										<p class="text-muted-foreground text-sm">Die Bewohner sind nicht angekommen.</p>
										<Button
											type="button"
											variant="outline"
											size="lg"
											class="h-11"
											onclick={() => attempt++}
										>
											<RefreshCwIcon class="size-4" />
											Erneut laden
										</Button>
									</div>
								{:else if residents.length === 0}
									<p class="text-muted-foreground py-2 text-sm">Keine Accounts gefunden.</p>
								{:else}
									<ul class="divide-y rounded-lg border">
										{#each residents as user (user.id)}
											{@const label = userLabel(user)}
											{@const photo = avatarUrl(user)}
											{@const on = picked.includes(user.id)}
											{@const share = preview.get(user.id)}
											<li class="flex items-center gap-3 px-3">
												<!-- Die Checkbox traegt den zugaenglichen Namen; der Rest der
												     Zeile ist nur Trefferflaeche fuer den Daumen (siehe
												     docs/pitfalls/designsystem.md). -->
												<Checkbox
													checked={on}
													onCheckedChange={() => togglePicked(user.id)}
													aria-label={label}
												/>
												<button
													type="button"
													class="flex min-w-0 flex-1 items-center gap-2 py-3 text-left"
													tabindex="-1"
													aria-hidden="true"
													onclick={() => togglePicked(user.id)}
												>
													<Avatar.Root class="size-7 shrink-0">
														{#if photo}
															<Avatar.Image src={photo} alt="" />
														{/if}
														<Avatar.Fallback class="text-xs">
															{(label || '?').charAt(0).toUpperCase()}
														</Avatar.Fallback>
													</Avatar.Root>
													<span class="min-w-0 flex-1 truncate text-sm">{label}</span>
													<!-- `!== undefined`, nicht truthy: ein Anteil von 0 Cent ist
													     ein Ergebnis und soll wie in der Liste unten dastehen. -->
													{#if on && share !== undefined}
														<span class="text-muted-foreground shrink-0 text-xs tabular-nums">
															{formatEuro(share)}
														</span>
													{/if}
												</button>
											</li>
										{/each}
									</ul>
								{/if}
							</div>
						{/if}

						<!-- Auch zugeklappt: ein unbrauchbarer Zustand faellt sonst nirgends
						     auf. Im guten Fall rendert das Snippet nichts, die zwei Zeilen
						     bleiben also so kompakt, wie sie aussehen. -->
						{@render splitWarning()}
					</div>
				</div>
			</Card.Content>

			<Card.Footer>
				<Button type="submit" size="lg" class="h-11 w-full" disabled={!valid || posting}>
					{#if posting}
						Trage ein …
					{:else if negative}
						Erstattung eintragen
					{:else}
						Ausgabe eintragen
					{/if}
				</Button>
			</Card.Footer>
		</form>
	</Card.Root>

	<!-- ------------------------------------------------------------ Salden -->
	{#if !expenses.loading && saldi.length > 0}
		<div>
			<p class="text-muted-foreground mb-1.5 px-1 text-xs font-medium tracking-wide uppercase">
				Salden
			</p>
			<ul class="surface divide-y">
				{#each saldi as row (row.id)}
					{@const label = nameOf(row.id)}
					{@const photo = avatarUrl(people.get(row.id))}
					{@const mine = row.id === auth.user?.id}
					<li>
						<!-- Nur die eigene Zeile ist antippbar: sie oeffnet die Uebersicht, wem
						     man was schuldet. Fremde Zeilen bleiben reine Anzeige. -->
						{#if mine}
							<button
								type="button"
								class="hover:bg-accent focus-visible:ring-ring/50 flex w-full items-center gap-3 px-3 py-3 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-inset"
								aria-haspopup="dialog"
								onclick={openMine}
							>
								{@render saldoRow(row, label, photo, true)}
							</button>
						{:else}
							<div class="flex items-center gap-3 px-3 py-3">
								{@render saldoRow(row, label, photo, false)}
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		</div>
	{/if}

	<!-- ------------------------------------------------------ Wer wem was -->
	{#if settlement.debts.length > 0}
		<div>
			<!-- Zugeklappt, wie die Warengruppen auf der Liste: dieselbe Aussage steht
			     schon in den Salden, hier nur nach Paaren aufgeschluesselt. -->
			<h2>
				<button
					type="button"
					class="text-muted-foreground focus-visible:ring-ring/50 flex h-11 w-full items-center gap-1.5 rounded-md px-1 text-left text-xs font-medium tracking-wide uppercase outline-none focus-visible:ring-[3px]"
					aria-expanded={debtsOpen}
					onclick={() => (debtsOpen = !debtsOpen)}
				>
					{#if debtsOpen}
						<ChevronDownIcon class="size-4 shrink-0" />
					{:else}
						<ChevronRightIcon class="size-4 shrink-0" />
					{/if}
					<span class="truncate">Wer wem was schuldet</span>
					<span class="shrink-0 normal-case">({settlement.debts.length})</span>
				</button>
			</h2>

			{#if debtsOpen}
				<ul class="surface divide-y">
					{#each settlement.debts as debt (debt.from + debt.to)}
						<li class="flex items-center gap-2 px-3 py-3">
							<span class="min-w-0 flex-1 truncate text-sm">{nameOf(debt.from)}</span>
							<ArrowRightIcon class="text-muted-foreground size-4 shrink-0" />
							<span class="min-w-0 flex-1 truncate text-sm">{nameOf(debt.to)}</span>
							<span class="shrink-0 text-sm font-medium tabular-nums">
								{formatEuro(debt.cents)}
							</span>
						</li>
					{/each}
				</ul>
				<!-- Die Richtung muss dastehen: wer Zahler und Empfaenger vertauscht,
				     *verdoppelt* die Schuld, statt sie zu tilgen -- und das sieht in der
				     Liste aus wie ein erledigter Ausgleich. -->
				<p class="text-muted-foreground mt-1.5 px-1 text-xs">
					Beglichen? Tipp oben auf deinen Saldo — dort lässt sich jede eigene Schuld mit einem
					Tipp als bezahlt eintragen.
				</p>
			{/if}
		</div>
	{/if}

	<!-- ----------------------------------------------------------- Ausgaben -->
	<div>
		<p class="text-muted-foreground mb-1.5 px-1 text-xs font-medium tracking-wide uppercase">
			Ausgaben
		</p>
		{#if expenses.loading}
			<p class="text-muted-foreground py-12 text-center text-sm">Lade …</p>
		{:else if expenses.items.length === 0}
			<p class="text-muted-foreground py-12 text-center text-sm">
				Noch keine Ausgaben eingetragen.
			</p>
		{:else}
			<!-- Neuste zuerst; die Reihenfolge kommt aus dem Store (sort '-created'). -->
			<ul class="surface divide-y">
				{#each expenses.items as expense (expense.id)}
					{@const counts = countsIn(expense)}
					{@const shares = splitShares(expense.amount_cents, expense.shared_with, expense.id)}
					<li class="flex items-start gap-2 py-3 pr-1 pl-3" in:enter out:leave>
						<div class="min-w-0 flex-1">
							<div class="flex items-baseline gap-2">
								<span class="min-w-0 flex-1 truncate font-medium">{expense.title}</span>
								<span class="shrink-0 font-medium tabular-nums">
									{formatEuro(expense.amount_cents)}
								</span>
							</div>
							<span class="text-muted-foreground block truncate text-xs">
								{metaFor(expense)}
							</span>
							{#if expense.unsent}
								<span class={['block text-xs', expense.sendError ? 'text-destructive' : 'text-primary']}>
									{expense.sendError
										? `Nicht gespeichert: ${expense.sendError}`
										: 'Noch nicht gesendet'}
								</span>
							{/if}
							<!-- Die Anteile nur zeigen, wenn sie auch zaehlen: `countsIn` ist
							     dieselbe Bedingung, an der die Auswertung eine Ausgabe
							     ueberspringt (fehlender Zahler nach einer Account-Loeschung).
							     Sonst stuenden hier Betraege, die in keinem Saldo vorkommen. -->
							{#if counts}
								<!-- Einzeln, weil bei einem Restcent nicht alle denselben
								     Betrag bekommen -- und das soll man sehen. -->
								<div class="mt-1 flex flex-wrap gap-1">
									{#each [...shares] as [id, cents] (id)}
										<Badge variant="outline" class="font-normal tabular-nums">
											{nameOf(id)}
											{formatEuro(cents)}
										</Badge>
									{/each}
								</div>
							{:else}
								<span class="text-muted-foreground block text-xs">
									Nicht aufgeteilt — zählt in keinem Saldo mit.
								</span>
							{/if}
						</div>
						<Button
							variant="ghost"
							size="icon"
							class="text-muted-foreground size-11 shrink-0"
							aria-label={`„${expense.title}“ löschen`}
							onclick={() => askDelete(expense)}
						>
							<Trash2Icon class="size-4" />
						</Button>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
</main>

<Sheet.Root bind:open={mineOpen}>
	<Sheet.Content side="bottom" class="safe-b max-h-[85dvh] gap-0 overflow-y-auto">
		<Sheet.Header class="p-4 pr-12">
			<Sheet.Title>Deine Schulden</Sheet.Title>
			<Sheet.Description>
				Überwiesen wird außerhalb der App. „Begleichen" trägt die Zahlung hier ein.
			</Sheet.Description>
		</Sheet.Header>

		<div class="flex flex-col gap-4 px-4 pb-4">
			{#if settleError}
				<Alert.Root variant="destructive">
					<Alert.Description>{settleError}</Alert.Description>
				</Alert.Root>
			{/if}

			{#if myDebts.length === 0 && owedToMe.length === 0}
				<p class="text-muted-foreground py-6 text-center text-sm">Du bist mit allen quitt.</p>
			{/if}

			{#if myDebts.length > 0}
				<div>
					<p class="text-muted-foreground mb-1.5 px-1 text-xs font-medium tracking-wide uppercase">
						Du schuldest
					</p>
					<ul class="divide-y rounded-lg border">
						{#each myDebts as debt (debt.to)}
							{@const busy = settling.includes(debt.to)}
							<li class="flex items-center gap-3 py-2 pr-2 pl-3">
								<span class="min-w-0 flex-1 truncate text-sm">{nameOf(debt.to)}</span>
								<span class="text-destructive shrink-0 text-sm font-medium tabular-nums">
									{formatEuro(debt.cents)}
								</span>
								<Button
									size="lg"
									class="h-11 shrink-0"
									disabled={busy}
									aria-label={`${formatEuro(debt.cents)} an ${nameOf(debt.to)} als bezahlt eintragen`}
									onclick={() => settle(debt)}
								>
									{busy ? 'Trage ein …' : 'Begleichen'}
								</Button>
							</li>
						{/each}
					</ul>
				</div>
			{/if}

			{#if owedToMe.length > 0}
				<div>
					<p class="text-muted-foreground mb-1.5 px-1 text-xs font-medium tracking-wide uppercase">
						Schuldet dir
					</p>
					<ul class="divide-y rounded-lg border">
						{#each owedToMe as debt (debt.from)}
							{@const former = formerIds.includes(debt.from)}
							{@const busy = settling.includes(debt.from)}
							<li class={['flex items-center gap-3', former ? 'py-2 pr-2 pl-3' : 'px-3 py-3']}>
								<span class="min-w-0 flex-1 truncate text-sm">
									{nameOf(debt.from)}
									{#if former}
										<span class="text-muted-foreground block text-xs">nicht mehr im Haushalt</span>
									{/if}
								</span>
								<span class="shrink-0 text-sm font-medium tabular-nums">
									{formatEuro(debt.cents)}
								</span>
								<!-- Wer ausgetragen ist, kann selbst nichts mehr eintragen; den
								     Ausgleich traegt dann der Glaeubiger ein. -->
								{#if former}
									<Button
										size="lg"
										variant="outline"
										class="h-11 shrink-0"
										disabled={busy}
										aria-label={`${formatEuro(debt.cents)} von ${nameOf(debt.from)} als erhalten eintragen`}
										onclick={() => settle(debt)}
									>
										{busy ? 'Trage ein …' : 'Erhalten'}
									</Button>
								{/if}
							</li>
						{/each}
					</ul>
				</div>
			{/if}
		</div>
	</Sheet.Content>
</Sheet.Root>

<AlertDialog.Root bind:open={confirmOpen}>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>
				{pending && pending.amount_cents < 0 ? 'Erstattung löschen?' : 'Ausgabe löschen?'}
			</AlertDialog.Title>
			<AlertDialog.Description>
				Verschiebt die Salden aller Beteiligten. Das lässt sich nicht zurücknehmen.
			</AlertDialog.Description>
		</AlertDialog.Header>

		{#if pending}
			<p class="text-muted-foreground text-xs">
				{pending.title} · {formatEuro(pending.amount_cents)}
			</p>
		{/if}

		<AlertDialog.Footer>
			<AlertDialog.Cancel class="h-11">Abbrechen</AlertDialog.Cancel>
			<AlertDialog.Action variant="destructive" class="h-11" onclick={confirmDelete}>
				Löschen
			</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
