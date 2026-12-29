# Realtime: Lücken und tote Verbindungen

Lesen, bevor du an `onResync`/`resync` (`pocketbase.svelte.js`) oder am Laden einer Liste drehst.

* **Eine Liste bleibt veraltet, obwohl die Subscription steht** (App war im Hintergrund,
  Funkloch). PocketBase liefert verpasste Events nie nach, und das SDK verbindet nach einem
  Abriss still neu. Eine Liste, die aktuell bleiben soll, meldet ihr Laden mit
  `onResync(load)` an: es läuft nach jedem `PB_CONNECT`, beim Zurückkommen und von Hand.
* **Nach dem Aufwachen kommt gar kein Event mehr, `pb.realtime.isConnected` ist aber `true`.**
  Die TCP-Verbindung ist tot, der Browser merkt es nicht. `renewRealtime()` löst deshalb
  `error` auf der EventSource aus — derselbe Weg wie ein echter Abriss. Nur bei stehendem
  Kanal: scheitert ein *erster* Aufbau, gibt das SDK auf, statt es erneut zu versuchen.
* **Nach zwei Abrissen kurz hintereinander verbindet das SDK nie wieder**
  (`eventSource` ist `null`, `reconnectAttempts` 0). Bricht ein Abriss den laufenden POST der
  Subscriptions ab, verschluckt das SDK den Abbruch, hält sich für verbunden und löscht den
  geplanten Reconnect. Deshalb wartet `renewRealtime()` das Senden ab, und
  `reviveRealtime()` baut einen aufgegebenen Kanal neu auf (alle 30 s geprüft).
* **Nach `unsubscribe('*')` und sofortigem `subscribe('*')` kommt kein Event mehr an**, kein
  Fehler, `isConnected` ist `true`. Die Themen sind dieselben wie zuletzt gesendet, also
  überspringt das SDK das Senden — und damit das Anhängen der Listener. Der Wrapper um
  `pb.realtime.subscribe` in `pocketbase.svelte.js` hängt sie immer an; nicht entfernen.
* **`signal` an einem SDK-Request wirkt nicht.** Ohne `requestKey: null` ersetzt die
  Auto-Cancellation das Signal durch ihr eigenes, der Timeout greift nie.
* **Laden kann sich überholen.** Mehrere `load()` laufen gleichzeitig; eine ältere Antwort
  darf weder eine neuere noch eine zwischenzeitliche Änderung überschreiben (`applied`,
  `sent` in `items.svelte.js`, `changes` in `expenses.svelte.js`).
* **Vor jedem Laden `pb.authStore.isValid` prüfen.** Mit abgelaufenem Token antwortet der
  Server als Gast mit 200 und leerer Liste — die überschriebe den Stand.
