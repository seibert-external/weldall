---
title: "How to: Weldall auf einem Server betreiben"
description: Weldall, PostgreSQL und HTTPS mit Docker Compose auf einem einzelnen Linux-Server betreiben, mit Backup, Upgrade und Rollback.
sidebar:
  label: "How to: Ein Server"
---

Diese Anleitung betreibt Weldall auf einem Linux-Server, zum Beispiel einer virtuellen Maschine bei einem beliebigen Hosting-Anbieter. Docker Compose startet drei Container: Weldall, PostgreSQL und Caddy, das das HTTPS-Zertifikat holt. Den Server betreibst du selbst: Updates des Betriebssystems, Backups und Überwachung sind deine Aufgabe.

[Docker-Images](../docker/) erklärt das Image, seine Tags und das Startverhalten.

## Bevor du beginnst

- Ein Server mit **x86-64**-Prozessor, weil das Image nur für `linux/amd64` gebaut ist. ARM-Server funktionieren nicht. In einem Test ohne Nutzer brauchten die drei Container rund 300 MB Arbeitsspeicher; 4 GB lassen Platz für Betriebssystem und Upgrades.
- Ein aktuelles Linux mit [Docker Engine und dem Compose-Plugin](https://docs.docker.com/engine/install/). Die Befehle unten laufen als `root` auf dem Server.
- Ein Hostname, dessen DNS-Eintrag auf den Server zeigt. Er wird zum Issuer deiner Installation, und Clients und Dienste speichern ihn. Wähle jetzt den endgültigen Namen.
- Ports 80 und 443 offen zum Internet, SSH nur von deinen eigenen Adressen. Nutze die Firewall deines Hosting-Anbieters: Von Docker veröffentlichte Ports umgehen `ufw`.
- Die Version, die du betreiben willst, als vollständiges `X.Y.Z`-Tag von [Docker Hub](https://hub.docker.com/r/seibertgroup/weldall/tags).
- Zugriff auf deinen Identity Provider, um einen OIDC-Client anzulegen, siehe [How to: Installer ausführen](../installer/).

:::note[Arbeiten mit einem Coding-Agenten]
Ein Agent mit SSH-Zugang kann die Schritte 1 bis 3 und 5 ausführen. Ein Mensch bestellt den Server, setzt den DNS-Eintrag, registriert die Apps beim Identity Provider und schließt den Installer ab. Der Agent darf `.env` nicht ausgeben oder in den Chat lesen; `cut -d= -f1 .env` zeigt die Namen ohne die Werte. Auch `docker compose config` und `docker inspect` geben die Werte aus; `docker compose config --quiet` prüft nur.
:::

## 1. Konfiguration erzeugen

Ersetze Domain und Version. Der Befehl schreibt die Secrets direkt in `.env` und gibt keines aus:

```sh
mkdir -p /opt/weldall && cd /opt/weldall
umask 077
set -o noclobber   # never overwrite an existing .env
{
  echo "WELDALL_DOMAIN=weldall.example.com"
  echo "WELDALL_VERSION=X.Y.Z"
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 32)"
  docker run --rm node:24-slim node -e '
const { generateKeyPairSync, randomBytes, randomUUID } = require("node:crypto");
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
console.log(`BETTER_AUTH_SECRET=${randomBytes(32).toString("base64url")}`);
console.log(`WELDALL_SETUP_TOKEN=${randomBytes(32).toString("base64url")}`);
console.log(`WELDALL_CREDENTIAL_ENCRYPTION_KEY=${randomBytes(32).toString("base64")}`);
console.log(`WELDALL_CONNECTOR_KEK=${randomBytes(32).toString("base64")}`);
console.log(`WELDALL_SIGNING_PRIVATE_JWK=${JSON.stringify(privateKey.export({ format: "jwk" }))}`);
console.log(`WELDALL_SIGNING_PUBLIC_JWK=${JSON.stringify(publicKey.export({ format: "jwk" }))}`);
console.log(`WELDALL_SIGNING_KID=${randomUUID()}`);'
} > .env
set +o noclobber
```

Schlägt der Befehl fehl, lösche die unvollständige `.env` und führe ihn erneut aus. Sobald Weldall einmal gestartet ist, lösche sie nie.

Lege eine Kopie von `.env` in deinem Passwortmanager ab. Ersetze die Schlüssel nie, solange die Installation besteht, siehe [Secrets erzeugen](../docker/#secrets-erzeugen). `WELDALL_CONNECTOR_KEK` und `WELDALL_CREDENTIAL_ENCRYPTION_KEY` entschlüsseln die Zugangsdaten in der Datenbank, bewahre sie deshalb getrennt von Datenbank-Backups auf.

## 2. Die zwei Dateien anlegen

Lege beide Dateien in `/opt/weldall` an:

```yaml
# compose.yaml
name: weldall

services:
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports: ["80:80", "443:443"]
    environment:
      WELDALL_DOMAIN: ${WELDALL_DOMAIN:?}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
    depends_on: [weldall]

  weldall:
    image: docker.io/seibertgroup/weldall:${WELDALL_VERSION:?}
    restart: unless-stopped
    env_file: .env
    environment:
      WELDALL_ISSUER: https://${WELDALL_DOMAIN:?}
      POSTGRES_URL: postgresql://weldall:${POSTGRES_PASSWORD:?}@postgres:5432/weldall
    depends_on:
      postgres:
        condition: service_healthy

  postgres:
    image: postgres:16
    restart: unless-stopped
    environment:
      POSTGRES_DB: weldall
      POSTGRES_USER: weldall
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?}
    volumes:
      - postgres-data:/var/lib/postgresql/data
    healthcheck:
      test: [CMD-SHELL, "pg_isready -U weldall -d weldall"]
      interval: 5s
      retries: 30

volumes:
  caddy-data:
  postgres-data:
```

```text
# Caddyfile
{$WELDALL_DOMAIN} {
	encode
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
	}
	reverse_proxy weldall:3000
}
```

Von außen ist nur Caddy erreichbar. Betreibe genau einen Weldall-Container, siehe [Warum genau ein Weldall-Container](../docker/#warum-genau-ein-weldall-container).

## 3. Starten und prüfen

```sh
docker compose up -d --wait
docker compose logs weldall | grep -i migrations
curl -fsS https://weldall.example.com/.well-known/openid-configuration
```

Das Log zeigt `All migrations have been successfully applied.`, und der letzte Befehl liefert JSON, dessen `issuer` deine URL ist. Das Zertifikat kann eine Minute dauern. Fehlt es danach noch, prüfe den DNS-Eintrag und Port 80, danach `docker compose logs caddy`.

## 4. Installer ausführen

Öffne `https://weldall.example.com/setup` und folge [How to: Installer ausführen](../installer/). Für Microsoft-Konten bereite vorher die App-Registrierung mit [How to: Entra ID](../entra-id/) vor. Das Operator-Setup-Token ist `WELDALL_SETUP_TOKEN` in `.env`; der Administrator liest es auf dem Server oder im Passwortmanager.

Weise danach den Personen, die Weldall nutzen dürfen, unter **Administration** > **Email assignments** den Scope `weldall:login` zu.

## 5. Datenbank sichern

```sh
#!/usr/bin/env bash
# backup.sh
set -euo pipefail
cd /opt/weldall
umask 077
mkdir -p backups
file="backups/weldall-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T postgres pg_dump -U weldall -d weldall --format=custom > "$file.part"
mv "$file.part" "$file"
find backups -name 'weldall-*.dump' -mtime +14 -delete
echo "$file"
```

Speichere das Skript als `/opt/weldall/backup.sh` und führe es jede Nacht aus:

```sh
chmod +x /opt/weldall/backup.sh
echo '15 2 * * * root /opt/weldall/backup.sh' > /etc/cron.d/weldall-backup
```

Die Dumps liegen auf demselben Server. Kopiere sie zusätzlich an einen anderen Ort, zum Beispiel mit den Server-Backups deines Anbieters. Ein solches Backup des ganzen Servers enthält auch `.env`; schütze es wie die Schlüssel selbst.

Zum Wiederherstellen speichere dieses Skript als `/opt/weldall/restore.sh`, mache es ausführbar und führe `./restore.sh backups/FILE.dump` aus. Probiere es einmal aus, bevor Personen mit der Installation arbeiten:

```sh
#!/usr/bin/env bash
# restore.sh: replaces the database with a dump
set -euo pipefail
cd /opt/weldall
dump=$(realpath -e "${1:?usage: ./restore.sh backups/FILE.dump}")
docker compose stop weldall
docker compose exec -T postgres dropdb -U weldall --force weldall
docker compose exec -T postgres createdb -U weldall weldall
docker compose exec -T postgres pg_restore -U weldall -d weldall --exit-on-error < "$dump"
docker compose up -d --wait
```

Alles, was nach dem Dump geschrieben wurde, geht verloren.

## Upgrade und Rollback

1. Führe `./backup.sh` aus und notiere die ausgegebene Datei.
2. Setze `WELDALL_VERSION` in `.env` auf die neue Version.
3. Führe `docker compose up -d --wait` aus und wiederhole die Prüfungen aus [Schritt 3](#3-starten-und-prüfen).

Nur die ältere Version zu starten ist kein Rollback, siehe [Upgrades und Rollbacks](../docker/#upgrades-und-rollbacks). Setze zuerst `WELDALL_VERSION` auf die alte Version zurück und stelle dann den Dump von vor dem Upgrade wieder her wie in [Schritt 5](#5-datenbank-sichern).

Caddy und PostgreSQL 16 aktualisierst du mit `docker compose pull caddy postgres` und `docker compose up -d --wait`.

## Nächste Schritte

- Installiere die [CLI](../sdks/) auf deinem eigenen Rechner und führe dann `weldall config set-issuer https://weldall.example.com` und `weldall login` aus.
- Die Seite [Connectors](../connectors/#microsoft-365-einrichten) verbindet Microsoft 365. Nutze dafür eine eigene App-Registrierung, nicht die Login-App.
- [Infrastructure as Code](../infrastructure-as-code/) hält die Konfiguration in Git.
