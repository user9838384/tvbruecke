# TV Br&uuml;cke Web

Macht einen Browser zum Fernseher. Statische Seite ohne Build und ohne Abh&auml;ngigkeiten.

1. Auf dem Fernseher die Seite &ouml;ffnen und **Fernseher (empfangen)** w&auml;hlen.
2. Am PC dieselbe Seite &ouml;ffnen, **Bildschirm senden** w&auml;hlen und den Code eingeben.

- Die Seite braucht **https** (oder localhost).
- Senden geht in Chrome, Edge und Firefox am PC. Handy-Browser k&ouml;nnen nur empfangen.
- Bild und Ton laufen direkt zwischen den Ger&auml;ten (WebRTC).
- Verbindungsaufbau &uuml;ber die &ouml;ffentlichen MQTT-Server `broker.emqx.io` und `broker.hivemq.com`. Die Nachrichten sind mit einem Schl&uuml;ssel aus dem Code verschl&uuml;sselt (PBKDF2, AES-GCM). Die Server sehen IP-Adressen und Zeitpunkte, aber nicht den Inhalt.
- STUN: `stun.l.google.com`. Einen TURN-Server gibt es nicht, deshalb klappt es nicht in jedem Netz.