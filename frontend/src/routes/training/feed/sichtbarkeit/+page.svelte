<script>
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import AlertCircleIcon from '@lucide/svelte/icons/circle-alert';
	import { auth, setTrainingPublic } from '$lib/pocketbase.svelte.js';
	import * as Card from '$lib/components/ui/card/index.js';
	import * as Alert from '$lib/components/ui/alert/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Checkbox } from '$lib/components/ui/checkbox/index.js';

	// Eigene Trainings im Feed (`users.training_public`). Erreichbar ueber den
	// Hinweis oben im Feed und -- falls Training ausgeblendet, der Feed aber noch
	// an ist -- ueber Profil -> Navigation. Sofort gespeichert; scheitert es,
	// springt der Haken zurueck.
	let trainingPublic = $state(Boolean(auth.user?.training_public));
	let busy = $state(false);
	let error = $state('');

	async function toggle(value) {
		busy = true;
		error = '';
		try {
			await setTrainingPublic(value);
		} catch (err) {
			trainingPublic = !value;
			error = err?.message ?? 'Speichern fehlgeschlagen';
		} finally {
			busy = false;
		}
	}
</script>

<main class="flex flex-1 flex-col gap-4 px-3 py-4">
	<div>
		<Button href="/training/feed" variant="ghost" class="text-muted-foreground -ml-2 h-11">
			<ArrowLeftIcon class="size-4" />
			Feed
		</Button>
	</div>

	<Card.Root>
		<Card.Header>
			<Card.Title>Trainings im Feed</Card.Title>
			<Card.Description>Wer deine Trainings sehen kann.</Card.Description>
		</Card.Header>

		<Card.Content class="flex flex-col gap-4">
			<div class="flex min-h-11 items-center gap-3">
				<Checkbox
					id="training-public"
					bind:checked={trainingPublic}
					disabled={busy}
					onCheckedChange={toggle}
				/>
				<Label for="training-public" class="flex-1 py-3">Trainings im Feed zeigen</Label>
			</div>
			<p class="text-muted-foreground -mt-2 text-sm">
				Alle in der App sehen dann, wann du trainiert hast: Training, Dauer, Übungen mit allen
				Sätzen und Gewichten und neue Bestwerte – keine Notizen. Gilt ab dem nächsten Eintrag;
				ausgeschaltet verschwinden auch deine bisherigen Beiträge aus dem Feed.
			</p>

			{#if error}
				<Alert.Root variant="destructive">
					<AlertCircleIcon />
					<Alert.Description>{error}</Alert.Description>
				</Alert.Root>
			{/if}
		</Card.Content>
	</Card.Root>
</main>
