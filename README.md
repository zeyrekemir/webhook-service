# Webhook-Zusteller

Ein Dienst, der Ereignisse zuverlässig an andere Systeme meldet, zum Beispiel „Bestellung bezahlt“ an die Buchhaltung und das Lager. Das klingt einfach, bis der Empfänger nicht antwortet oder der eigene Server abstürzt. Dieser Dienst versucht es weiter, bis jede Nachricht angekommen ist.

![Weg eines Ereignisses und Ergebnis der Vorführung: 1.000 angenommen, 1.000 angekommen](bilder/ueberblick.png)

Geschrieben in TypeScript mit den Bordmitteln von Node.js 24. Zur Laufzeit wird keine fremde Bibliothek gebraucht.

## Ausprobieren

```
npm install
npm run demo
```

Die Demo schickt 1.000 Ereignisse an einen Empfänger, der 40 % aller Anfragen ablehnt:

```
Events accepted:    1000
Events arrived:     1000
Requests needed:    1680
Time:               5.7 s
```

## Aufbau

```mermaid
sequenceDiagram
  participant A as Eigene Anwendung
  participant D as Webhook-Zusteller
  participant E as Empfänger
  A->>D: POST /events
  Note over D: Ereignis und Zustellungen<br/>in einer Transaktion speichern
  D-->>A: 202 angenommen
  D->>E: Nachricht mit Signatur
  E-->>D: 503
  Note over D: warten, jedes Mal länger
  D->>E: dieselbe Nachricht, dieselbe ID
  E-->>D: 200
```

| Anfrage | Zweck |
|---|---|
| `POST /endpoints` | Empfänger anlegen. Die Antwort enthält den Schlüssel für die Signatur. |
| `POST /events` | Ereignis melden. Mit `Idempotency-Key` ist eine Wiederholung gefahrlos. |
| `GET /deliveries?status=failed` | Fehlgeschlagene Zustellungen ansehen |
| `POST /deliveries/:id/retry` | Eine davon noch einmal versuchen |

## Entscheidungen

**Mindestens einmal statt genau einmal.** Stürzt der Dienst ab, nachdem der Empfänger die Nachricht bekommen hat, aber bevor das notiert ist, wird sie erneut geschickt. Genau einmal ist über ein Netzwerk nicht erreichbar. Jede Nachricht behält deshalb ihre ID, damit Empfänger Wiederholungen erkennen.

**Aufträge auf Zeit.** Wer eine Zustellung übernimmt, bekommt sie nur für einige Sekunden. Bricht der Prozess ab, läuft die Zeit aus, und die Zustellung ist wieder frei. Meldet sich ein verspäteter Prozess doch noch, wird sein Ergebnis verworfen.

**Wartezeit mit Zufall.** Die Pausen zwischen den Versuchen verdoppeln sich und werden zufällig gestreut. Sonst würden alle wartenden Nachrichten einen gerade erholten Empfänger im selben Moment treffen.

**Ein langsamer Empfänger bremst die anderen nicht.** Pro Empfänger läuft nur eine begrenzte Zahl von Anfragen gleichzeitig.

**Schutz des internen Netzes.** Kunden bestimmen die Zieladresse selbst und könnten damit interne Systeme ansprechen lassen (SSRF). Private Adressen werden daher abgelehnt. Geprüft wird die Adresse, zu der die Verbindung wirklich aufgebaut wird, damit sich die DNS-Antwort nicht zwischen Prüfung und Verbindung ändern kann.

**Signatur.** Jede Nachricht ist nach dem Verfahren von [Standard Webhooks](https://www.standardwebhooks.com/) mit HMAC-SHA256 signiert. Der Zeitpunkt ist mitsigniert, sodass alte Nachrichten nicht wiederverwendet werden können.

## Tests

47 Tests, darunter einer, der den Prozess viermal hart beendet, während Nachrichten unterwegs sind. Alle 200 angenommenen Ereignisse müssen trotzdem ankommen.

```
npm test
npm run check
npm run lint
```

## Betrieb

```
docker build -t webhook-zusteller .
docker run -p 8080:8080 -v webhooks:/data -e API_TOKEN=... webhook-zusteller
```

`API_TOKEN` braucht mindestens 32 Zeichen. Weitere Einstellungen stehen in `src/main.ts`.

## Grenzen

- Die Daten liegen in SQLite. Das reicht für einen Server. Für mehrere wäre PostgreSQL der nächste Schritt.
- Die Reihenfolge der Nachrichten ist nicht garantiert.
- Die Schlüssel für die Signatur liegen lesbar in der Datenbank, weil sie zum Signieren gebraucht werden.

---

Mehmet Emir Zeyrek. Entwickelt mit Unterstützung von KI.
