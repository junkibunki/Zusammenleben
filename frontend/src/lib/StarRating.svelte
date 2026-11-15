<script>
	import StarIcon from '@lucide/svelte/icons/star';

	/**
	 * Sterne 1 bis 5. Ohne `readonly` ein Auswahlfeld: Tipp auf einen Stern
	 * setzt die Bewertung, Tipp auf den schon gewaehlten nimmt sie zurueck (0).
	 */
	let { value = $bindable(0), readonly = false, label = 'Bewertung' } = $props();

	const STARS = [1, 2, 3, 4, 5];
</script>

{#if readonly}
	{#if value > 0}
		<span class="flex items-center gap-0.5" role="img" aria-label={`${value} von 5 Sternen`}>
			{#each STARS as n (n)}
				<StarIcon
					class={[
						'size-3.5',
						n <= value ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground/40'
					]}
				/>
			{/each}
		</span>
	{/if}
{:else}
	<div class="flex items-center" role="radiogroup" aria-label={label}>
		{#each STARS as n (n)}
			<button
				type="button"
				role="radio"
				aria-checked={value === n}
				aria-label={`${n} ${n === 1 ? 'Stern' : 'Sterne'}`}
				class="flex size-11 touch-manipulation items-center justify-center rounded-md"
				onclick={() => (value = value === n ? 0 : n)}
			>
				<StarIcon
					class={[
						'size-6',
						n <= value ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground/50'
					]}
				/>
			</button>
		{/each}
	</div>
{/if}
