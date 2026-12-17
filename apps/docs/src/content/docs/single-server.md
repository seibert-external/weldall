---
title: "How to: Run Weldall on one server"
description: Run Weldall, PostgreSQL and HTTPS on a single Linux server with Docker Compose, including backup, upgrade and rollback.
sidebar:
  label: "How to: One server"
---

This guide runs Weldall on one Linux server, for example a virtual machine at any hosting provider. Docker Compose starts three containers: Weldall, PostgreSQL, and Caddy, which obtains the HTTPS certificate. You operate the server yourself: updates of the operating system, backups and monitoring are your job.

[Docker images](../docker/) explains the image, its tags and its start-up behavior.

## Before you start

- A server with an **x86-64** processor, because the image is built for `linux/amd64` only. ARM servers do not work. In a test without users, the three containers used about 300 MB of memory; 4 GB leaves room for the operating system and upgrades.
- A current Linux with [Docker Engine and the Compose plugin](https://docs.docker.com/engine/install/). The commands below run as `root` on the server.
- A host name whose DNS record points to the server. It becomes the issuer of your installation, and clients and services store it. Choose the final name now.
- Ports 80 and 443 open to the internet, and SSH only from your own addresses. Use your hosting provider's firewall: ports published by Docker bypass `ufw`.
- The version you want to run, a full `X.Y.Z` tag from [Docker Hub](https://hub.docker.com/r/seibertgroup/weldall/tags).
- Access to your identity provider to create an OIDC client, see [How to: Run the installer](../installer/).

:::note[Working with a coding agent]
An agent with SSH access can carry out steps 1 to 3 and 5. A person orders the server, sets the DNS record, registers the apps at the identity provider and completes the installer. The agent must not print `.env` or read it into the chat; `cut -d= -f1 .env` shows the names without the values. `docker compose config` and `docker inspect` print the values too; `docker compose config --quiet` only validates.
:::

## 1. Generate the configuration

Replace the domain and the version. The command writes the secrets straight to `.env` and prints none of them:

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

If the command fails, delete the incomplete `.env` and run it again. Once Weldall has started, never delete it.

Store a copy of `.env` in your password manager. Never replace its keys while the installation exists, see [Generate the secrets](../docker/#generate-the-secrets). `WELDALL_CONNECTOR_KEK` and `WELDALL_CREDENTIAL_ENCRYPTION_KEY` decrypt the credentials in the database, so keep them separate from database backups.

## 2. Add the two files

Create both files in `/opt/weldall`:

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

Only Caddy is reachable from outside. Run exactly one Weldall container, see [Why exactly one Weldall container](../docker/#why-exactly-one-weldall-container).

## 3. Start and check

```sh
docker compose up -d --wait
docker compose logs weldall | grep -i migrations
curl -fsS https://weldall.example.com/.well-known/openid-configuration
```

The log shows `All migrations have been successfully applied.`, and the last command returns JSON whose `issuer` is your URL. The certificate can take a minute. If it is still missing, check the DNS record and port 80, then `docker compose logs caddy`.

## 4. Run the installer

Open `https://weldall.example.com/setup` and follow [How to: Run the installer](../installer/). For Microsoft accounts, prepare the app registration with [How to: Entra ID](../entra-id/) first. The operator setup token is `WELDALL_SETUP_TOKEN` in `.env`; the administrator reads it on the server or in the password manager.

Afterwards assign `weldall:login` to the people who may use Weldall, under **Administration** > **Email assignments**.

## 5. Back up the database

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

Save it as `/opt/weldall/backup.sh` and run it every night:

```sh
chmod +x /opt/weldall/backup.sh
echo '15 2 * * * root /opt/weldall/backup.sh' > /etc/cron.d/weldall-backup
```

The dumps are on the same server. Copy them to another place as well, for example with your provider's server backups. Such a backup of the whole server also contains `.env`; protect it like the keys themselves.

To restore a dump, save this script as `/opt/weldall/restore.sh`, make it executable and run `./restore.sh backups/FILE.dump`. Try it once before people use the installation:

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

Everything written after the dump is lost.

## Upgrade and roll back

1. Run `./backup.sh` and note the file it prints.
2. Set `WELDALL_VERSION` in `.env` to the new version.
3. Run `docker compose up -d --wait` and repeat the checks from [step 3](#3-start-and-check).

Starting the older version alone is not a rollback, see [Upgrades and rollbacks](../docker/#upgrades-and-rollbacks). Set `WELDALL_VERSION` back to the old version first, then restore the dump from before the upgrade as in [step 5](#5-back-up-the-database).

To update Caddy and PostgreSQL 16, run `docker compose pull caddy postgres` and `docker compose up -d --wait`.

## Next steps

- Install the [CLI](../sdks/) on your own computer, then run `weldall config set-issuer https://weldall.example.com` and `weldall login`.
- [Connectors](../connectors/#set-up-microsoft-365) connects Microsoft 365. Use a separate app registration for it, not the login app.
- [Infrastructure as code](../infrastructure-as-code/) keeps the configuration in Git.
