---
title: Connectors
description: Google-, Atlassian-Cloud- und Microsoft-365-APIs im Namen der angemeldeten Person aufrufen.
---

Connectors rufen einen Dienst **im Namen der nutzenden Person** auf. Jede Person verbindet ihr eigenes Konto und gibt den Zugriff frei. Weldall speichert die Zugangsdaten verschlüsselt auf dem Server und führt die Aufrufe aus; Provider-Tokens gelangen nie in die CLI.

Google, Atlassian Cloud (Jira und Confluence) und Microsoft 365 werden als Connector-Provider unterstützt. Du möchtest einen anderen Dienst mit API-Token anbinden? Das geht schon heute über eine [Resource](../service-configuration/), die Anfragen weiterleitet und den Token serverseitig verwahrt.

Connectoren/geteilte Verbindungen können deaktiviert angelegt, in der UI provisioniert und anschließend ausdrücklich aktiviert werden. Provisionierung/Rotation aktiviert sie nicht; beide müssen für Aufrufe aktiv sein. [IaC](../infrastructure-as-code/#öffentliche-konfiguration-secrets-nur-in-der-ui) verwaltet öffentliche Konfiguration/Import, niemals Secrets.

## Google einrichten

Lege unter **Admin → Connectors** einen Google-Connector mit deiner Google-OAuth-Client-ID und dem Client-Secret an. Hinterlege `https://weldall.example.com/api/connectors/google/callback` bei Google als erlaubte Redirect-URI und ersetze die Domain durch deine Weldall-URL. Wähle die angebotenen Google-Berechtigungen und die nötigen Weldall-Scopes aus und aktiviere den Connector.

Mehrere Deployments können sich einen OAuth-Client über eine Weiterleitung auf einem anderen Host teilen. Beschreibe den Connector dafür per [Infrastructure as Code](../infrastructure-as-code/) mit `redirectUri` auf die Adresse der Weiterleitung und hinterlege bei Google nur diese Adresse. Weldall schickt dann `redirectUri` an Google und beginnt den OAuth-`state` mit dem eigenen Host und `~`; die Weiterleitung gibt `code` und `state` an `/api/connectors/google/callback` auf diesem Host weiter. Mit dem optionalen `allowedEmailDomains` können sich nur Google-Konten verbinden, deren E-Mail-Domain genau einer dieser Domains entspricht; bei allen anderen Konten widerruft Weldall die Tokens. Beim Bearbeiten in der Admin-Oberfläche bleiben beide Felder erhalten. Eine Änderung von `redirectUri` oder `allowedEmailDomains` löscht das gespeicherte Client-Secret, wie eine Änderung der Client-ID. Vertraue dem OAuth-Client in der Google-Admin-Konsole unter Security, API controls, App access control, sonst sehen Nutzende Googles Warnung vor einer nicht verifizierten App.

Danach können alle berechtigten Personen ihr eigenes Konto verbinden. Für einen Connector mit dem Key `google`:

```sh
weldall connectors
weldall connections connect google --name my-google
weldall request --connection my-google \
  https://www.googleapis.com/calendar/v3/calendars/primary/events
```

Gib beim Verbinden den Kalenderzugriff frei, um dieses Beispiel zu nutzen. Connector-Anfragen verwenden `--connection` statt `--scope`. Die Verbindung gehört dir und funktioniert auf allen Geräten, auf denen du angemeldet bist.

Der Google-Connector unterstützt außerdem OAuth-Berechtigungen für lesenden BigQuery-Zugriff, das Einfügen von Zeilen und die vollständige Verwaltung. Administratoren wählen aus, welche Berechtigungen angeboten werden; Nutzende sehen und bestätigen nur diese Auswahl. Eine Verbindung mit lesendem BigQuery-Zugriff kann beispielsweise eine Abfrage als verbundene Person ausführen, sodass deren zeilen- und spaltenbezogene BigQuery-Zugriffsregeln erhalten bleiben:

```sh
weldall request --connection my-google -X POST \
  --json '{"query":"SELECT name FROM `my-project.analytics.customers` LIMIT 10","useLegacySql":false,"maximumBytesBilled":"10000000"}' \
  https://bigquery.googleapis.com/bigquery/v2/projects/my-project/queries
```

Außerdem gibt es Drive-Lesezugriff, mit dem eine Verbindung Dateien auflistet und liest, sowie Sheets- und Docs-Berechtigungen, mit denen sie Tabellen und Dokumente liest und bearbeitet. Die dateibezogene Drive-Berechtigung `drive.file` legt Dateien an und ändert, teilt oder löscht nur Dateien, die mit derselben Google-App angelegt wurden. Zusammen mit dem Lesezugriff kopiert sie eine bestehende Vorlage in einen Ordner, in den die Person schreiben darf. Vollen Drive-Zugriff gibt es nicht. Einen Bereich aus einer bestehenden Tabelle und danach ein bestehendes Dokument lesen zum Beispiel:

```sh
weldall request --connection my-google \
  'https://sheets.googleapis.com/v4/spreadsheets/<spreadsheet-id>/values/Sheet1!A1:D20'
weldall request --connection my-google \
  https://docs.googleapis.com/v1/documents/<document-id>
```

Bestätige dafür beim Einrichten die passende Berechtigung. Tabellennamen mit Leerzeichen oder Sonderzeichen müssen URL-kodiert werden. Zellen schreibst du mit `-X PUT` auf dieselbe `values`-URL plus `?valueInputOption=RAW`. So wird Text unverändert gespeichert und nie als Formel ausgewertet.

Chat-Berechtigungen listen Spaces auf, lesen Nachrichten und senden Nachrichten im Namen der Person; zum Senden braucht das Google-Cloud-Projekt des OAuth-Clients eine konfigurierte Chat-App. Die neuesten Nachrichten eines Space listest du zum Beispiel so:

```sh
weldall request --connection my-google \
  'https://chat.googleapis.com/v1/spaces/<space-id>/messages?pageSize=20&orderBy=createTime%20DESC'
```

Außerdem gibt es Google-Ads-Zugriff. Google kennt dafür nur die Berechtigung `adwords`, die auch Änderungen erlaubt; eine Verbindung, die nur Berichte braucht, kann also trotzdem Kampagnen ändern. Im Google-Cloud-Projekt des OAuth-Clients muss die Google Ads API aktiv sein und eine Zugriffsstufe über Test haben; die beantragst du auf der Übersichtsseite der API in der Cloud Console. Einen Developer Token verlangt Google nicht mehr. Gib `login-customer-id` mit, wenn du das Konto über ein Verwaltungskonto erreichst. Eine GAQL-Suche zum Beispiel:

```sh
weldall request --connection my-google -X POST \
  -H 'login-customer-id: <manager-customer-id>' \
  --json '{"query":"SELECT campaign.name, metrics.clicks FROM campaign WHERE segments.date DURING LAST_7_DAYS"}' \
  https://googleads.googleapis.com/v26/customers/<customer-id>/googleAds:search
```

Die Google-Tasks-Berechtigung `tasks` liest, erstellt, ändert und löscht Aufgaben und Aufgabenlisten der Person. Im Google-Cloud-Projekt des OAuth-Clients muss die Google Tasks API aktiviert sein. Zum Beispiel die Aufgabenlisten und dann die offenen Aufgaben einer Liste:

```sh
weldall request --connection my-google \
  https://tasks.googleapis.com/tasks/v1/users/@me/lists
weldall request --connection my-google \
  'https://tasks.googleapis.com/tasks/v1/lists/<list-id>/tasks?showCompleted=false&showAssigned=true'
```

Für Slides, Forms und Kontakte gibt es eigene Berechtigungen. `presentations` liest und bearbeitet Präsentationen. `forms.body` liest und bearbeitet Formulare, `forms.responses.readonly` liest deren Antworten. `contacts.readonly` liest die Kontakte der Person, `contacts` erstellt, ändert und löscht sie auch endgültig. Aktiviere im Google-Cloud-Projekt des OAuth-Clients die Google Slides API, Google Forms API oder People API. Zum Beispiel eine Präsentation, die Antworten auf ein Formular und die Kontakte der Person lesen:

```sh
weldall request --connection my-google \
  https://slides.googleapis.com/v1/presentations/<presentation-id>
weldall request --connection my-google \
  https://forms.googleapis.com/v1/forms/<form-id>/responses
weldall request --connection my-google \
  'https://people.googleapis.com/v1/people/me/connections?personFields=names,emailAddresses'
```

Eine Automation kann die Google-Verbindung einer Person für die Aufrufe nutzen, die die Person bestätigt hat: lesende Aufrufe und schreibende aus einer festen Liste. Siehe [Verbindungsfreigaben](../connection-leases/#schreibende-aufrufe-für-google).

Mit `weldall connections disconnect my-google` entfernst du sie wieder. Weldall versucht, den Zugriff bei Google zu widerrufen, und löscht die gespeicherte Verbindung. Lässt sich der Widerruf nicht bestätigen, bittet dich die CLI, ihn in deinen Google-Kontoeinstellungen abzuschließen.

## Atlassian Cloud einrichten

### 1. OAuth-App konfigurieren

Erstelle eine **ressourcenbezogene OAuth-2.0-Integration (3LO)** in der [Atlassian Developer Console](https://developer.atlassian.com/console/myapps/). Aktiviere die Freigabe, die benötigten Jira- oder Confluence-Berechtigungen und die User Identity API (`read:me`). Hinterlege `https://weldall.example.com/api/connectors/atlassian/callback` mit deiner Weldall-Domain als Callback. Weldall fordert `read:me` und `offline_access` automatisch an.

Wie bei Google können sich mehrere Deployments eine Atlassian-App über eine Weiterleitung auf einem anderen Host teilen. Beschreibe den Connector dafür per [Infrastructure as Code](../infrastructure-as-code/) mit `redirectUri` auf die Adresse der Weiterleitung und hinterlege nur diese Adresse als Callback-URL der App. Weldall schickt dann `redirectUri` an Atlassian und beginnt den OAuth-`state` mit dem eigenen Host und `~`; die Weiterleitung gibt `code` und `state` an `/api/connectors/atlassian/callback` auf diesem Host weiter. Mit dem optionalen `allowedEmailDomains` können sich nur Atlassian-Konten verbinden, deren E-Mail-Domain genau einer dieser Domains entspricht. Atlassian bietet keinen Token-Widerruf, daher verwirft Weldall die Tokens aller anderen Konten, und die Person entfernt die App in ihren Atlassian-Kontoeinstellungen. Beim Bearbeiten in der Admin-Oberfläche bleiben beide Felder erhalten. Eine Änderung von `redirectUri` oder `allowedEmailDomains` löscht das gespeicherte Client-Secret, wie eine Änderung der Client-ID.

### 2. Unternehmens-Sites freigeben

Trage unter **Admin → Connectors → Atlassian Cloud** Client-ID und Client-Secret ein, wähle Produkte und Berechtigungen und aktiviere den Connector. Ergänze die erlaubten Site-Cloud-IDs. Die jeweilige `cloudId` findest du unter `https://your-site.atlassian.net/_edge/tenant_info`. Ohne Einträge akzeptiert Weldall jede Site, die eine Person freigibt, etwa bei einer von Testinstanzen geteilten App; die Grenze ist dann `allowedEmailDomains`.

### 3. Konto verbinden

Für einen Connector namens `company-jira`:

```sh
weldall connections connect company-jira --name my-jira
weldall request --connection my-jira \
  https://api.atlassian.com/ex/jira/CLOUD_ID/rest/api/3/myself
```

Wähle auf Atlassians Freigabeseite eine Site. Weldall prüft sie gegen die Allowlist. Jede weitere Site benötigt eine eigene Verbindung. Atlassian merkt sich jede Site, die du für die App freigegeben hast. Haben mehrere davon noch keine Verbindung, nenne die gewünschte: `weldall connections connect jira --name my-jira --site company.atlassian.net`. Scheitert eine Autorisierung, liefert `weldall connections status <attempt> --json` den Grund als `failure.code` und `failure.message`; für Atlassian-Sites sind die Codes `site_ambiguous`, `site_not_approved`, `site_not_allowed` und `site_already_connected`. `weldall connections show my-jira` zeigt die Site-ID, fertige Request-Beispiele und Hinweise zur Paginierung. Mit `--agentic` erhältst du die Ausgabe für Agenten.

Requests verwenden `api.atlassian.com`, nicht die Domain der Site. Für Confluence-Seiten lautet der Pfad `/ex/confluence/CLOUD_ID/wiki/api/v2/pages`.

Eine Automation kann die Jira-und-Confluence-Verbindung einer Person für die Aufrufe nutzen, die die Person bestätigt hat: lesende Aufrufe und schreibende aus einer festen Liste. Siehe [Verbindungsfreigaben](../connection-leases/#schreibende-aufrufe-für-jira-und-confluence).

:::note[Verbindung entfernen]
`weldall connections disconnect my-jira` entfernt die Verbindung aus Weldall. Um den Atlassian-Zugriff zu widerrufen, entferne die App in deinen [Atlassian-Kontoeinstellungen](https://id.atlassian.com/manage-profile/apps). Das kann weitere Verbindungen derselben App betreffen.
:::

Weldall meldet die Atlassian-Konto-IDs seiner Verbindungen alle 7 Tage an Atlassian, wie Atlassian es von Apps verlangt, die Kontodaten speichern, und löscht die Verbindungen von Konten, die Atlassian als geschlossen meldet.

## Microsoft 365 einrichten

### 1. App registrieren

Lege im [Microsoft Entra Admin Center](https://entra.microsoft.com) eine App-Registrierung mit **Single tenant only** und ein Client-Secret an; die Schritte zeigt [How to: Entra ID](../entra-id/). Hinterlege `https://weldall.example.com/api/connectors/microsoft/callback` mit deiner Weldall-Domain als Redirect-URI der Plattform **Web**. Füge unter **API permissions** diese delegierten Microsoft-Graph-Berechtigungen hinzu:

- immer: `openid`, `profile`, `offline_access` und `User.Read`
- zum Lesen nach Bedarf: `Files.Read`, `Files.Read.All`, `Sites.Read.All`, `Mail.Read` oder `Calendars.Read`
- zum Lesen von Teams nach Bedarf: `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `Chat.Read` oder `ChannelMessage.Read.All`
- zum Lesen von Besprechungstranskripten und Planner nach Bedarf: `OnlineMeetings.Read`, `OnlineMeetingTranscript.Read.All` oder `Tasks.Read`
- zum Schreiben nach Bedarf: `Files.ReadWrite`, `Files.ReadWrite.All`, `Sites.Selected` oder `Mail.ReadWrite`
- zum Senden von Mails, Ändern von Terminen und Bearbeiten von Aufgaben nach Bedarf: `Mail.Send`, `Calendars.ReadWrite` oder `Tasks.ReadWrite`
- zum Schreiben in Teams nach Bedarf: `ChannelMessage.Send` oder `ChatMessage.Send`

Unterstützt wird nur die globale Microsoft-Cloud.

### 2. Zustimmung erteilen

Dürfen Nutzende in deinem Tenant Apps nicht selbst zustimmen, muss ein Administrator für diese Berechtigungen **Grant admin consent** wählen.

:::caution[Zustimmung und erlaubte Berechtigungen müssen übereinstimmen]
Microsoft stellt Tokens mit **allen** Graph-Berechtigungen aus, denen für die App zugestimmt wurde, auch wenn weniger angefordert wurden. Weldall lehnt ein Token ab, das nicht genau zu den Berechtigungen des Connectors passt; Nutzende bestätigen deshalb alle. Für unterschiedliche Berechtigungen verwende getrennte App-Registrierungen und Connectoren: Ein Lese- und ein Schreib-Connector mit derselben App scheitern mit `grant_mismatch`. Passe nach einer Änderung beide Seiten an, widerrufe entfernte Zustimmungen und bitte die Nutzenden, sich neu zu verbinden.
:::

### 3. Connector anlegen

Trage unter **Admin → Connectors → Microsoft 365** **Directory (tenant) ID**, **Application (client) ID** und das Client-Secret ein. Wähle die erlaubten Berechtigungen und die nötigen Weldall-Scopes aus und aktiviere den Connector.

### 4. Konto verbinden

Für einen Connector mit dem Key `microsoft`:

```sh
weldall connections connect microsoft --name my-microsoft
weldall request --connection my-microsoft \
  'https://graph.microsoft.com/v1.0/me/messages?$top=5&$select=subject,from'
```

Dieses Beispiel braucht die Berechtigung `Mail.Read`. Erlaubt sind nur URLs von Microsoft Graph `v1.0`, nicht `beta`. `subscriptions` und `$batch` werden nicht unterstützt; Elemente in einem Ordner namens `subscriptions` erreichst du über ihre ID.

### Schreiben

Ein Connector mit `Files.ReadWrite`, `Files.ReadWrite.All`, `Sites.Selected` oder `Mail.ReadWrite` kann Dateien bis 10 MB hochladen und ersetzen, Excel-Bereiche ändern und Mail-Entwürfe anlegen. Zum Senden braucht er `Mail.Send`: Dann sendet der Agent Mails, Antworten und Weiterleitungen, mit `Mail.ReadWrite` auch Entwürfe. Mit `Calendars.ReadWrite` legt er Termine an, ändert und sagt sie ab und beantwortet Einladungen. Microsoft schickt Einladungen und Änderungen sofort an die Teilnehmenden, abschalten lässt sich das nicht. Mit `Tasks.ReadWrite` legt er Planner-Pläne, -Buckets und -Aufgaben an und ändert sie (auch Checklisten und Links, die eine Änderung auch entfernen kann), ebenso To-Do-Listen und -Aufgaben, auch geteilte. Planner kann die zugewiesenen Personen benachrichtigen. Mit `ChannelMessage.Send` schreibt er Nachrichten und Antworten in die Kanäle der Person, mit `ChatMessage.Send` Nachrichten in ihre Chats; alle dort bekommen sie sofort. Weiterleiten von Einladungen braucht `Mail.Send` oder `Calendars.ReadWrite`, Kalender freigeben lässt Weldall den Agenten nicht. Jeder andere Microsoft-Connector ist nur lesend: Weldall lässt nur `GET`, `HEAD` und `POST /v1.0/search/query` durch. `DELETE`, `permanentDelete` und das Verschieben von Mails oder Mail-Ordnern lehnt Weldall für jeden Microsoft-Connector ab.

`Sites.Selected` erreicht nur die SharePoint-Sites, die ein Administrator für die App freigegeben hat, mit der je Site erteilten Rolle (`read` oder `write`). Gib jede Site mit `POST https://graph.microsoft.com/v1.0/sites/{site-id}/permissions` über eine App mit `Sites.FullControl.All` frei und nenne dabei die Application (client) ID dieses Connectors. Schreiben geht dann nur, wo der eigene Zugriff der Person und die Site-Rolle es beide erlauben. `Sites.Selected` lässt sich nicht mit `Files.Read.All`, `Files.ReadWrite.All` oder `Sites.Read.All` kombinieren, die jede Site erreichen.

:::caution[Jede Änderung bestätigen]
Mails und Dateien können Anweisungen an den Agenten enthalten. Mit `Mail.Send`, `Calendars.ReadWrite`, `Tasks.ReadWrite`, `ChannelMessage.Send` oder `ChatMessage.Send` erreicht eine Änderung andere Menschen, sobald sie bestätigt ist. Setze für jede Gruppe, deren Mitglieder die Scopes eines Schreib-Connectors bekommen, in der [Client-Policy](../infrastructure-as-code/#client-policy) `approvalMode: approve`, damit der Client jede Änderung zur Bestätigung zeigt. Unter den Gruppen einer Person gewinnt der freizügigste Modus, prüfe also auch ihre anderen Gruppen: Eine Gruppe mit `smart_approve` oder `auto` hebt es auf.
:::

Eine Automation kann die Microsoft-365-Verbindung einer Person für die Aufrufe nutzen, die die Person bestätigt hat: lesende Aufrufe und schreibende aus einer festen Liste. Siehe [Verbindungsfreigaben](../connection-leases/#schreibende-aufrufe-für-microsoft-365).

:::note[Dateiinhalte]
Lade Dateien mit `/contentStream` statt `/content` herunter: Graph beantwortet `/content` mit einer Weiterleitung auf einen anderen Host, und Weldall folgt Weiterleitungen des Providers nicht. Antworten von Graph zu Dateien enthalten auch Download-Adressen, die ohne Anmeldung funktionieren (`@microsoft.graph.downloadUrl`); Weldall entfernt sie.
:::

### Teams

Ein Connector mit den lesenden Teams-Berechtigungen liest die Teams, Kanäle, Chats und Kanalnachrichten der Person und durchsucht Teams-Nachrichten. Nur mit den lesenden Berechtigungen kann er Nachrichten nicht senden, ändern oder löschen. `ChannelMessage.Read.All` braucht immer Admin-Consent; ohne ihn bittet die Anmeldung um Freigabe durch einen Administrator.

Ein Connector mit `ChannelMessage.Send` oder `ChatMessage.Send` lässt auch den eigenen Agenten der Person über ihre Verbindung in Teams schreiben, ohne Freigabe. Gib diese Berechtigungen einem Connector für Automationen, damit sich nur verbindet, wer Automationen in Teams schreiben lässt.

Microsoft drosselt das Lesen von Teams-Nachrichten je App-Registrierung und je Chat oder Kanal, siehe [Microsoft Graph throttling limits](https://learn.microsoft.com/en-us/graph/throttling-limits).

### Besprechungstranskripte und Planner

Mit `OnlineMeetings.Read` und `OnlineMeetingTranscript.Read.All` findet ein Connector eine Teams-Besprechung über ihren Teilnahmelink und liest ihre Transkripte. Das geht für Besprechungen aus dem Kalender, die noch nicht abgelaufen sind. `OnlineMeetingTranscript.Read.All` braucht immer Admin-Consent, und der Mandant kann den Transkriptzugriff für Apps abschalten. `Tasks.Read` liest die Planner-Pläne und -Aufgaben sowie die To-Do-Listen der Person. Ändern kann keine der Berechtigungen etwas; Pläne, Buckets, Aufgaben und To-Do-Listen anlegen und ändern geht mit `Tasks.ReadWrite` (siehe Schreiben).

:::note[Verbindung entfernen]
`weldall connections disconnect my-microsoft` entfernt die Verbindung aus Weldall. Um den Microsoft-Zugriff zu widerrufen, öffne [My Apps](https://myapps.microsoft.com) und wähle **Anwendung verwalten**; vom Administrator erteilte Berechtigungen kann nur ein Administrator entfernen. Beides kann weitere Verbindungen derselben App betreffen.
:::

## Dateien im Desktop-Client

In einem Desktop-Client mit der Weldall-Extension kann der Agent mit Dateien arbeiten. Eine Mitarbeiterin bittet um eine Zusammenfassung eines Word-Berichts in OneDrive, und der Agent öffnet die Datei. Ein Mitarbeiter zieht ein unterschriebenes PDF in den Chat und bittet den Agenten, es in einem SharePoint-Ordner abzulegen, und der Agent lädt es hoch.

**Dateien öffnen.** Der Agent kann Word-, Excel-, PowerPoint- und PDF-Dateien aus einer Verbindung öffnen. Die Extension speichert eine Kopie im Arbeitsordner des Chats, prüft, ob die Datei wie der angeforderte Typ beginnt, und gibt dem Agenten den Pfad zum Lesen. Kopien, die der Agent nicht verändert hat, entfernt die Extension, wenn sie beendet wird.

**Dateien hochladen.** Der Agent kann nur Dateien hochladen, die die Person dem Chat angehängt hat, per Drag-and-drop oder über die Büroklammer. Andere Dateien vom Rechner kann er nicht auswählen. Fragt der Client die Änderung zur Bestätigung an, listet die Bestätigung die Dateien auf. Uploads funktionieren mit einer Verbindung oder einer [Ressource](../service-configuration/), etwa um ein PDF an einen Datensatz in deinem eigenen Service anzuhängen.

Administratoren schalten diese Funktionen nicht eigens frei. Die Person braucht eine Verbindung, deren Berechtigungen den Vorgang erlauben: eine Leseberechtigung wie Microsoft `Files.Read` zum Öffnen und eine Schreibberechtigung wie `Files.ReadWrite` zum Hochladen (siehe [Schreiben](#schreiben)). Ein Upload an eine Ressource braucht den Weldall-Scope, den ihr Skill nennt.

:::note[Grenzen]

- Über eine Verbindung überträgt Weldall höchstens 10 MB pro Anfrage, in beide Richtungen.
- Der Agent kann höchstens 25 MB pro Datei und 100 MB pro Chat-Sitzung öffnen. Andere Dateitypen werden nicht unterstützt.
- Ein Upload darf höchstens 100 MB pro Datei groß sein.
- Ein Client, der der Extension die angehängten Dateien nicht meldet, kann keine Datei hochladen.

:::

## Anfragelimits

Weldall erlaubt **60 Anfragen pro Verbindung innerhalb eines 60-Sekunden-Zeitfensters**. Ist das Limit erreicht, antwortet Weldall mit HTTP `429`, bevor OpenBao oder der Provider kontaktiert werden. Anfragen, die diese Prüfung passieren, zählen auch dann, wenn sie später fehlschlagen. Das ist ein Limit von Weldall; die API-Limits des Providers gelten zusätzlich. Die `429` von Weldall trägt `Retry-After` in Sekunden, und jede Fehlerantwort von Weldall nennt ihren Code in `x-weldall-error`, den eine Antwort des Providers nie trägt.

Pro Person sind außerdem höchstens **10 offene, noch nicht abgelaufene Verbindungsversuche** erlaubt, über alle Connectoren hinweg. Jeder Versuch ist zehn Minuten gültig. Brich unbenötigte Versuche ab oder warte, bis sie abgelaufen sind, bevor du einen weiteren startest.

## Zugangsdaten verschlüsseln

Weldall erzeugt bei jeder Speicherung einen neuen 32-Byte-Schlüssel und verschlüsselt damit die Zugangsdaten. Dieser Datenschlüssel (DEK) wird wiederum mit einem zweiten Schlüssel (KEK) verschlüsselt. Das Verfahren heißt **Envelope Encryption**.

In PostgreSQL liegen nur die verschlüsselten Zugangsdaten und der verschlüsselte DEK. Beim Lesen wird zuerst der DEK entschlüsselt, danach entschlüsselt Weldall damit die Zugangsdaten. Der KEK bleibt außerhalb der Datenbank. Ein gestohlenes Datenbank-Backup allein reicht deshalb nicht aus, um die Zugangsdaten zu lesen.

### Schlüssel verwalten

Beim Anlegen eines Connectors wählst du, wo der KEK verwaltet wird. Diese Auswahl lässt sich später nicht ändern, auch nicht per API oder IaC. Für einen Wechsel legst du einen neuen Connector an; die betroffenen Personen müssen ihre Konten dann erneut verbinden.

- **`LOCAL_ENV` (Standard):** Hinterlege den KEK in `WELDALL_CONNECTOR_KEK` auf dem Weldall-Server. Er muss aus 32 zufälligen Bytes bestehen, Base64-kodiert sein und unabhängig von den anderen Schlüsseln erzeugt werden. Alle `LOCAL_ENV`-Connectoren verwenden denselben KEK. Bewahre ihn unverändert im Secret Manager auf, getrennt von den Datenbank-Backups. Wer Datenbank und KEK besitzt, kann die Zugangsdaten dieser Connectoren entschlüsseln.
- **`OPENBAO`:** OpenBao verwaltet für jeden Connector einen eigenen Transit-Schlüssel vom Typ `aes256-gcm96` und legt ihn beim ersten Verschlüsseln an. Weldall ruft OpenBao einmal pro Schreibvorgang auf, um den DEK zu verschlüsseln, und einmal pro Lesevorgang, um ihn zu entschlüsseln. Du kannst den Transit-Schlüssel in OpenBao rotieren, ohne bereits gespeicherte Zugangsdaten neu zu verschlüsseln; sie bleiben lesbar.

OAuth-Client-Secrets verschlüsselt Weldall weiterhin mit `WELDALL_CREDENTIAL_ENCRYPTION_KEY`, unabhängig vom gewählten Envelope-Provider.

### OpenBao einrichten

Setze auf dem Weldall-Server die Adresse deines OpenBao-Servers und ein Zugriffstoken:

```dotenv
WELDALL_OPENBAO_HOST=https://openbao.example.com
WELDALL_OPENBAO_TOKEN=...
```

Aktiviere in OpenBao die Transit-Engine unter `transit/`. Das Token braucht nur diese Berechtigungen:

```hcl
path "transit/encrypt/weldall-connector-*" { capabilities = ["create", "update"] }
path "transit/decrypt/weldall-connector-*" { capabilities = ["update"] }
```

Verwende ein verlängerbares Token, am besten ein [periodisches Token](https://openbao.org/docs/concepts/tokens/#periodic-tokens). Weldall verlängert es beim Start und danach täglich; so bleibt es gültig, solange Weldall läuft. Dafür braucht das Token die `default`-Policy oder:

```hcl
path "auth/token/renew-self" { capabilities = ["update"] }
```

Weldall protokolliert jede Verlängerung mit der Restlaufzeit (`connector.openbao_token.renewed`) und jeden Fehlschlag (`connector.openbao_token.renewal_failed`) und läuft in beiden Fällen weiter. Ein nicht verlängerbares Token funktioniert weiter; der Fehlschlag steht dann einmal täglich im Log. Läuft das Token ab, während Weldall gestoppt ist, musst du es ersetzen.

Weldall benötigt OpenBao nur beim Verschlüsseln und Entschlüsseln der Verbindungsdaten. Fehlt eine Variable, ist OpenBao nicht erreichbar oder wird das Token abgelehnt, schlägt der betroffene Vorgang mit HTTP `503` fehl. Die Fehlermeldung enthält keine geheimen Daten. Weldall startet trotzdem, Connectoren lassen sich weiterhin verwalten und `LOCAL_ENV`-Connectoren bleiben nutzbar.

Sichere OpenBao zusätzlich zur PostgreSQL-Datenbank. Weldall rotiert oder löscht keine Transit-Schlüssel automatisch. Wenn du einen Connector gelöscht hast und seinen Schlüssel nicht mehr brauchst, entferne den zugehörigen `weldall-connector-*`-Schlüssel selbst in OpenBao.
