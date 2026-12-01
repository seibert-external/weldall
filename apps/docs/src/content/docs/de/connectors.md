---
title: Connectors
description: Google-, Atlassian-Cloud- und Microsoft-365-APIs im Namen der angemeldeten Person aufrufen.
---

Connectors rufen einen Dienst **im Namen der nutzenden Person** auf. Jede Person verbindet ihr eigenes Konto und gibt den Zugriff frei. Weldall speichert die Zugangsdaten verschlüsselt auf dem Server und führt die Aufrufe aus; Provider-Tokens gelangen nie in die CLI.

Google, Atlassian Cloud (Jira und Confluence) und Microsoft 365 werden als Connector-Provider unterstützt. Du möchtest einen anderen Dienst mit API-Token anbinden? Das geht schon heute über eine [Resource](../service-configuration/), die Anfragen weiterleitet und den Token serverseitig verwahrt.

Connectoren/geteilte Verbindungen können deaktiviert angelegt, in der UI provisioniert und anschließend ausdrücklich aktiviert werden. Provisionierung/Rotation aktiviert sie nicht; beide müssen für Aufrufe aktiv sein. [IaC](../infrastructure-as-code/#öffentliche-konfiguration-secrets-nur-in-der-ui) verwaltet öffentliche Konfiguration/Import, niemals Secrets.

## Google einrichten

Lege unter **Admin → Connectors** einen Google-Connector mit deiner Google-OAuth-Client-ID und dem Client-Secret an. Hinterlege `https://weldall.example.com/api/connectors/google/callback` bei Google als erlaubte Redirect-URI und ersetze die Domain durch deine Weldall-URL. Wähle die angebotenen Google-Berechtigungen und die nötigen Weldall-Scopes aus und aktiviere den Connector.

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

Außerdem gibt es Drive-Lesezugriff, mit dem eine Verbindung Dateien auflistet und liest, sowie Sheets- und Docs-Berechtigungen, mit denen sie Tabellen und Dokumente liest und bearbeitet. Vollen Drive-Zugriff gibt es nicht. Einen Bereich aus einer bestehenden Tabelle und danach ein bestehendes Dokument lesen zum Beispiel:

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

Mit `weldall connections disconnect my-google` entfernst du sie wieder. Weldall versucht, den Zugriff bei Google zu widerrufen, und löscht die gespeicherte Verbindung. Lässt sich der Widerruf nicht bestätigen, bittet dich die CLI, ihn in deinen Google-Kontoeinstellungen abzuschließen.

## Atlassian Cloud einrichten

### 1. OAuth-App konfigurieren

Erstelle eine **ressourcenbezogene OAuth-2.0-Integration (3LO)** in der [Atlassian Developer Console](https://developer.atlassian.com/console/myapps/). Aktiviere die Freigabe, die benötigten Jira- oder Confluence-Berechtigungen und die User Identity API (`read:me`). Hinterlege `https://weldall.example.com/api/connectors/atlassian/callback` mit deiner Weldall-Domain als Callback. Weldall fordert `read:me` und `offline_access` automatisch an.

### 2. Unternehmens-Sites freigeben

Trage unter **Admin → Connectors → Atlassian Cloud** Client-ID und Client-Secret ein, wähle Produkte und Berechtigungen und aktiviere den Connector. Ergänze die erlaubten Site-Cloud-IDs. Die jeweilige `cloudId` findest du unter `https://your-site.atlassian.net/_edge/tenant_info`.

### 3. Konto verbinden

Für einen Connector namens `company-jira`:

```sh
weldall connections connect company-jira --name my-jira
weldall request --connection my-jira \
  https://api.atlassian.com/ex/jira/CLOUD_ID/rest/api/3/myself
```

Wähle auf Atlassians Freigabeseite eine Site. Weldall prüft sie gegen die Allowlist. Jede weitere Site benötigt eine eigene Verbindung. `weldall connections show my-jira` zeigt die Site-ID, fertige Request-Beispiele und Hinweise zur Paginierung. Mit `--agentic` erhältst du die Ausgabe für Agenten.

Requests verwenden `api.atlassian.com`, nicht die Domain der Site. Für Confluence-Seiten lautet der Pfad `/ex/confluence/CLOUD_ID/wiki/api/v2/pages`.

:::note[Verbindung entfernen]
`weldall connections disconnect my-jira` entfernt die Verbindung aus Weldall. Um den Atlassian-Zugriff zu widerrufen, entferne die App in deinen [Atlassian-Kontoeinstellungen](https://id.atlassian.com/manage-profile/apps). Das kann weitere Verbindungen derselben App betreffen.
:::

## Microsoft 365 einrichten

### 1. App registrieren

Lege im [Microsoft Entra Admin Center](https://entra.microsoft.com) eine App-Registrierung **nur für Konten in diesem Organisationsverzeichnis** an. Hinterlege `https://weldall.example.com/api/connectors/microsoft/callback` mit deiner Weldall-Domain als Redirect-URI der Plattform **Web** und erstelle ein Client-Secret. Füge unter **API-Berechtigungen** diese delegierten Microsoft-Graph-Berechtigungen hinzu:

- immer: `openid`, `profile`, `offline_access` und `User.Read`
- nach Bedarf: `Files.Read`, `Files.Read.All`, `Sites.Read.All`, `Mail.Read` oder `Calendars.Read`

Unterstützt wird nur die globale Microsoft-Cloud.

### 2. Zustimmung erteilen

Dürfen Nutzende in deinem Tenant Apps nicht selbst zustimmen, muss ein Administrator für diese Berechtigungen **Administratorzustimmung erteilen** wählen.

:::caution[Zustimmung und erlaubte Berechtigungen müssen übereinstimmen]
Microsoft stellt Tokens mit **allen** Graph-Berechtigungen aus, denen ein Administrator oder die Person für die App bereits zugestimmt hat, auch wenn weniger angefordert wurden. Nutzende bestätigen deshalb alle Berechtigungen, die der Connector erlaubt, und Weldall lehnt ein Token ab, das nicht genau dazu passt.

Für unterschiedliche Berechtigungen verwende getrennte App-Registrierungen und Connectoren. Änderst du später die erlaubten oder zugestimmten Berechtigungen, ändere beide und bitte die Nutzenden, sich neu zu verbinden. Entfernst du eine Berechtigung, widerrufe auch bereits erteilte Zustimmungen von Nutzenden.
:::

### 3. Connector anlegen

Trage unter **Admin → Connectors → Microsoft 365** die Verzeichnis-ID (Tenant), die Anwendungs-ID (Client) und das Client-Secret ein. Wähle die erlaubten Berechtigungen und die nötigen Weldall-Scopes aus und aktiviere den Connector.

### 4. Konto verbinden

Für einen Connector mit dem Key `microsoft`:

```sh
weldall connections connect microsoft --name my-microsoft
weldall request --connection my-microsoft \
  'https://graph.microsoft.com/v1.0/me/messages?$top=5&$select=subject,from'
```

Dieses Beispiel braucht die Berechtigung `Mail.Read`. Erlaubt sind nur URLs von Microsoft Graph `v1.0`, nicht `beta`. Abos (`subscriptions`) und `$batch` werden nicht unterstützt. Alle angebotenen Berechtigungen sind nur lesend.

:::note[Dateiinhalte]
Lade Dateien mit `/contentStream` statt `/content` herunter: Graph beantwortet `/content` mit einer Weiterleitung auf einen anderen Host, und Weldall folgt Weiterleitungen des Providers nicht.
:::

:::note[Verbindung entfernen]
`weldall connections disconnect my-microsoft` entfernt die Verbindung aus Weldall. Microsoft kann die Tokens einer einzelnen App nicht widerrufen. Um selbst erteilte Berechtigungen zu widerrufen, öffne [My Apps](https://myapps.microsoft.com) und wähle bei der App **Anwendung verwalten**. Vom Administrator erteilte Berechtigungen kann nur ein Administrator entfernen. Das kann weitere Verbindungen derselben App betreffen.
:::

## Anfragelimits

Weldall erlaubt **60 Anfragen pro Verbindung innerhalb eines 60-Sekunden-Zeitfensters**. Ist das Limit erreicht, antwortet Weldall mit HTTP `429`, bevor OpenBao oder der Provider kontaktiert werden. Anfragen, die diese Prüfung passieren, zählen auch dann, wenn sie später fehlschlagen. Das ist ein Limit von Weldall; die API-Limits des Providers gelten zusätzlich.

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

Weldall benötigt OpenBao nur beim Verschlüsseln und Entschlüsseln der Verbindungsdaten. Fehlt eine Variable, ist OpenBao nicht erreichbar oder wird das Token abgelehnt, schlägt der betroffene Vorgang mit HTTP `503` fehl. Die Fehlermeldung enthält keine geheimen Daten. Weldall startet trotzdem, Connectoren lassen sich weiterhin verwalten und `LOCAL_ENV`-Connectoren bleiben nutzbar.

Sichere OpenBao zusätzlich zur PostgreSQL-Datenbank. Weldall rotiert oder löscht keine Transit-Schlüssel automatisch. Wenn du einen Connector gelöscht hast und seinen Schlüssel nicht mehr brauchst, entferne den zugehörigen `weldall-connector-*`-Schlüssel selbst in OpenBao.
