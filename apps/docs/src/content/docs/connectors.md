---
title: Connectors
description: Call Google, Atlassian Cloud and Microsoft 365 APIs on behalf of the signed-in user.
---

Connectors let you call a service **on behalf of the user**. Each person connects their own account and approves access. Weldall keeps the credentials encrypted on the server and makes the calls; provider tokens never reach the CLI.

Google, Atlassian Cloud (Jira and Confluence) and Microsoft 365 are supported connector providers. Want to use another service with an API token? You can already do that through a [resource](../service-configuration/) that proxies requests to it and keeps the token server-side.

Connectors/shared connections can be created disabled and provisioned in the UI, then explicitly enabled. Provisioning/rotation does not enable them; both must be enabled for use. [IaC](../infrastructure-as-code/#public-configuration-ui-only-credentials) manages public configuration/import, never secrets.

## Set up Google

In **Admin → Connectors**, add a Google connector with your Google OAuth client ID and secret. Register `https://weldall.example.com/api/connectors/google/callback` as an authorized redirect URI in Google, replacing the origin with your Weldall URL. Choose the Google permissions to offer and the Weldall scopes users need to access the connector, then enable it.

Several deployments can share one OAuth client through a relay on another host. Declare the connector through [infrastructure as code](../infrastructure-as-code/) with `redirectUri` set to the relay's address and register only that address in Google. Weldall then sends `redirectUri` to Google and starts the OAuth `state` with its own host followed by `~`; the relay forwards `code` and `state` to `/api/connectors/google/callback` on that host. Optional `allowedEmailDomains` limits connections to Google accounts whose email domain is exactly one of these; Weldall revokes the tokens of any other account. Editing the connector in the administration UI keeps both fields. Changing `redirectUri` or `allowedEmailDomains` clears the stored client secret, like a client ID change. Trust the OAuth client in the Google Admin console under Security, API controls, App access control, or users see Google's unverified-app warning.

Users can then connect their own account. For a connector with the key `google`:

```sh
weldall connectors
weldall connections connect google --name my-google
weldall request --connection my-google \
  https://www.googleapis.com/calendar/v3/calendars/primary/events
```

Approve Calendar access during setup to use this example. Use `--connection` instead of `--scope` for connector requests. The connection belongs to you and works across your signed-in devices.

The Google connector also supports BigQuery's read-only, row-insertion, and full-management OAuth permissions. Administrators choose which permissions to offer; users only see and approve those choices. For example, a connection with read-only BigQuery access can run a query as the connected user, preserving that user's BigQuery row- and column-level access:

```sh
weldall request --connection my-google -X POST \
  --json '{"query":"SELECT name FROM `my-project.analytics.customers` LIMIT 10","useLegacySql":false,"maximumBytesBilled":"10000000"}' \
  https://bigquery.googleapis.com/bigquery/v2/projects/my-project/queries
```

It also offers Drive read-only access, which lists and reads files, and Sheets and Docs permissions, which read and edit spreadsheets and documents. Drive's per-file permission `drive.file` creates files and changes, shares or deletes only files created with the same Google app. Together with read-only access, it copies an existing template into a folder the person can write to. Full Drive access is not offered. For example, read a range from an existing spreadsheet, then read an existing document:

```sh
weldall request --connection my-google \
  'https://sheets.googleapis.com/v4/spreadsheets/<spreadsheet-id>/values/Sheet1!A1:D20'
weldall request --connection my-google \
  https://docs.googleapis.com/v1/documents/<document-id>
```

Approve the matching permission during setup. URL-encode sheet names with spaces or special characters. Write cells with `-X PUT` on the same `values` URL plus `?valueInputOption=RAW`, so text is stored as entered and never evaluated as a formula.

Chat permissions list spaces, read messages and send messages as the person; sending needs a Chat app configured in the Google Cloud project that owns the OAuth client. For example, list the latest messages in a space:

```sh
weldall request --connection my-google \
  'https://chat.googleapis.com/v1/spaces/<space-id>/messages?pageSize=20&orderBy=createTime%20DESC'
```

It also offers Google Ads access. Google has only one Ads permission, `adwords`, which also allows changes, so a connection that needs only reports can still change campaigns. The Google Cloud project that owns the OAuth client needs the Google Ads API enabled and an access level above Test, which you apply for on the API's overview page in the Cloud Console. Google no longer requires a developer token. Pass `login-customer-id` when you reach the account through a manager account. For example, run a GAQL search:

```sh
weldall request --connection my-google -X POST \
  -H 'login-customer-id: <manager-customer-id>' \
  --json '{"query":"SELECT campaign.name, metrics.clicks FROM campaign WHERE segments.date DURING LAST_7_DAYS"}' \
  https://googleads.googleapis.com/v26/customers/<customer-id>/googleAds:search
```

The Google Tasks permission `tasks` reads, creates, changes and deletes the person's tasks and task lists. The Google Tasks API must be enabled in the Google Cloud project of the OAuth client. For example, list the task lists, then the open tasks of one list:

```sh
weldall request --connection my-google \
  https://tasks.googleapis.com/tasks/v1/users/@me/lists
weldall request --connection my-google \
  'https://tasks.googleapis.com/tasks/v1/lists/<list-id>/tasks?showCompleted=false&showAssigned=true'
```

Slides, Forms and Contacts have their own permissions. `presentations` reads and edits presentations. `forms.body` reads and edits forms, and `forms.responses.readonly` reads their responses. `contacts.readonly` reads the person's contacts, and `contacts` also creates, changes and permanently deletes them. Enable the Google Slides API, Google Forms API or People API in the Google Cloud project of the OAuth client. For example, read a presentation, the responses to a form and the person's contacts:

```sh
weldall request --connection my-google \
  https://slides.googleapis.com/v1/presentations/<presentation-id>
weldall request --connection my-google \
  https://forms.googleapis.com/v1/forms/<form-id>/responses
weldall request --connection my-google \
  'https://people.googleapis.com/v1/people/me/connections?personFields=names,emailAddresses'
```

An automation can use a person's Google connection for the calls the person confirmed: reads, and writes from a fixed list. See [Connection leases](../connection-leases/#writes-for-google).

To remove it, run `weldall connections disconnect my-google`. Weldall attempts to revoke access at Google and removes the stored connection. If revocation cannot be confirmed, the CLI asks you to finish in your Google account settings.

## Set up Atlassian Cloud

### 1. Configure the OAuth app

Create a **resource-level OAuth 2.0 (3LO) integration** in the [Atlassian developer console](https://developer.atlassian.com/console/myapps/). Enable sharing, add the Jira or Confluence permissions you need, and enable the User Identity API (`read:me`). Register `https://weldall.example.com/api/connectors/atlassian/callback` with your Weldall origin. Weldall requests `read:me` and `offline_access` automatically.

Several deployments can share one Atlassian app through a relay on another host, as with Google. Declare the connector through [infrastructure as code](../infrastructure-as-code/) with `redirectUri` set to the relay's address and register only that address as the app's callback URL. Weldall then sends `redirectUri` to Atlassian and starts the OAuth `state` with its own host followed by `~`; the relay forwards `code` and `state` to `/api/connectors/atlassian/callback` on that host. Optional `allowedEmailDomains` limits connections to Atlassian accounts whose email domain is exactly one of these. Atlassian offers no token revocation, so Weldall discards the tokens of any other account and the owner removes the app in their Atlassian account settings. Editing the connector in the administration UI keeps both fields. Changing `redirectUri` or `allowedEmailDomains` clears the stored client secret, like a client ID change.

### 2. Allow company sites

Under **Admin → Connectors → Atlassian Cloud**, enter the client ID and secret, select products and permissions, and enable the connector. Add the allowed site cloud IDs; you can find each site's `cloudId` at `https://your-site.atlassian.net/_edge/tenant_info`. Without any, Weldall accepts every site a user grants, for example on an app shared by trial deployments, where `allowedEmailDomains` is the boundary.

### 3. Connect your account

For a connector named `company-jira`, run:

```sh
weldall connections connect company-jira --name my-jira
weldall request --connection my-jira \
  https://api.atlassian.com/ex/jira/CLOUD_ID/rest/api/3/myself
```

Choose a site on Atlassian's consent screen. Weldall checks it against the allowlist. Each additional site needs a separate connection. Atlassian remembers every site you approved for the app, so when several of them have no connection yet, name the one you mean: `weldall connections connect jira --name my-jira --site company.atlassian.net`. When an authorization fails, `weldall connections status <attempt> --json` gives the reason as `failure.code` and `failure.message`; for Atlassian sites the codes are `site_ambiguous`, `site_not_approved`, `site_not_allowed` and `site_already_connected`. `weldall connections show my-jira` shows the site ID, ready-to-use request examples, and pagination instructions. Use `--agentic` for agent-oriented output.

Requests use `api.atlassian.com`, not the site's own domain. For Confluence pages, use `/ex/confluence/CLOUD_ID/wiki/api/v2/pages`.

An automation can use a person's Jira and Confluence connection for the calls the person confirmed: reads, and writes from a fixed list. See [Connection leases](../connection-leases/#writes-for-jira-and-confluence).

:::note[Disconnect]
`weldall connections disconnect my-jira` removes the connection from Weldall. To revoke Atlassian access, remove the app in your [Atlassian account settings](https://id.atlassian.com/manage-profile/apps). This can affect other connections using that app.
:::

Weldall reports the Atlassian account IDs of its connections to Atlassian every 7 days, as Atlassian requires of apps that store account data, and deletes the connections of accounts Atlassian reports as closed.

## Set up Microsoft 365

### 1. Register the app

Create a **Single tenant only** app registration and a client secret in the [Microsoft Entra admin center](https://entra.microsoft.com); [How to: Entra ID](../entra-id/) shows the steps. Add `https://weldall.example.com/api/connectors/microsoft/callback` with your Weldall origin as a redirect URI of the **Web** platform. Under **API permissions**, add these delegated Microsoft Graph permissions:

- always: `openid`, `profile`, `offline_access` and `User.Read`
- to read, as needed: `Files.Read`, `Files.Read.All`, `Sites.Read.All`, `Mail.Read` or `Calendars.Read`
- to read Teams, as needed: `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `Chat.Read` or `ChannelMessage.Read.All`
- to read meeting transcripts and Planner, as needed: `OnlineMeetings.Read`, `OnlineMeetingTranscript.Read.All` or `Tasks.Read`
- to write, as needed: `Files.ReadWrite`, `Files.ReadWrite.All`, `Sites.Selected` or `Mail.ReadWrite`
- to send mail, change events and edit tasks, as needed: `Mail.Send`, `Calendars.ReadWrite` or `Tasks.ReadWrite`
- to post to Teams, as needed: `ChannelMessage.Send` or `ChatMessage.Send`

Only the global Microsoft cloud is supported.

### 2. Grant consent

If users may not consent to apps in your tenant, an administrator must select **Grant admin consent** for these permissions.

:::caution[Consent and allowed permissions must match]
Microsoft issues tokens with **every** Graph permission consented for the app, even if fewer were requested. Weldall rejects a token that does not match the connector's permissions exactly, so users approve all of them. For different sets, use separate app registrations and connectors: a read-only and a write connector that share one app fail with `grant_mismatch`. After a change, update both sides, revoke removed user consents and ask users to reconnect.
:::

### 3. Add the connector

Under **Admin → Connectors → Microsoft 365**, enter the directory (tenant) ID, the application (client) ID and the client secret. Choose the allowed permissions and the Weldall scopes users need, then enable the connector.

### 4. Connect your account

For a connector with the key `microsoft`:

```sh
weldall connections connect microsoft --name my-microsoft
weldall request --connection my-microsoft \
  'https://graph.microsoft.com/v1.0/me/messages?$top=5&$select=subject,from'
```

This example needs the `Mail.Read` permission. Only Microsoft Graph `v1.0` URLs are accepted, not `beta`. `subscriptions` and `$batch` are not supported; address items in a folder named `subscriptions` by ID.

### Writing

A connector with `Files.ReadWrite`, `Files.ReadWrite.All`, `Sites.Selected` or `Mail.ReadWrite` can upload and replace files up to 10 MB, change Excel ranges and create mail drafts. Sending needs `Mail.Send`: the agent then sends mails, replies and forwards, and drafts with `Mail.ReadWrite`. With `Calendars.ReadWrite` it creates, changes and cancels events and answers invitations. Microsoft sends invitations and updates to attendees right away, and this cannot be turned off. With `Tasks.ReadWrite` it creates and changes Planner plans, buckets and tasks (including checklists and links, which a change can also remove) and To Do lists and tasks, including shared ones. Planner can notify assignees. With `ChannelMessage.Send` it posts messages and replies in the user's channels, with `ChatMessage.Send` it sends messages in the user's chats; everyone there gets them right away. Forwarding an invitation needs `Mail.Send` or `Calendars.ReadWrite`, and Weldall does not let the agent share calendars. Any other Microsoft connector is read-only: Weldall passes only `GET`, `HEAD` and `POST /v1.0/search/query`. Weldall rejects `DELETE`, `permanentDelete` and moving mail or mail folders for every Microsoft connector.

`Sites.Selected` reaches only the SharePoint sites an administrator granted to the app, with the role (`read` or `write`) granted per site. Grant each site with `POST https://graph.microsoft.com/v1.0/sites/{site-id}/permissions` from an app that holds `Sites.FullControl.All`, naming this connector's application (client) ID. A user can then write only where both their own access and the site role allow it. `Sites.Selected` cannot be combined with `Files.Read.All`, `Files.ReadWrite.All` or `Sites.Read.All`, which reach every site.

:::caution[Confirm every change]
Mails and files can contain instructions aimed at the agent. With `Mail.Send`, `Calendars.ReadWrite`, `Tasks.ReadWrite`, `ChannelMessage.Send` or `ChatMessage.Send`, a change reaches other people as soon as it is confirmed. Give every group whose members get the scopes of a write connector the [client policy](../infrastructure-as-code/#client-policy) `approvalMode: approve`, so the client shows each change for confirmation. The most permissive mode among an employee's groups wins, so check their other groups too: one group with `smart_approve` or `auto` lifts it.
:::

An automation can use a person's Microsoft 365 connection for the calls the person confirmed: reads, and writes from a fixed list. See [Connection leases](../connection-leases/#writes-for-microsoft-365).

:::note[File contents]
Download files with `/contentStream` instead of `/content`: Graph answers `/content` with a redirect to another host, and Weldall does not follow provider redirects. Graph's answers about files also carry download addresses that work without a sign-in (`@microsoft.graph.downloadUrl`); Weldall removes them.
:::

### Teams

A connector with the Teams read permissions reads the user's teams, channels, chats and channel messages, and searches Teams messages. With the read permissions alone it cannot send, change or delete messages. `ChannelMessage.Read.All` always needs admin consent; without it, sign-in asks for administrator approval.

A connector with `ChannelMessage.Send` or `ChatMessage.Send` also lets the person's own agent post to Teams through their connection, without a lease. Give these permissions to a connector used for automations, so that only the people who let automations post to Teams connect to it.

Microsoft throttles reading Teams messages per app registration and per chat or channel, see [Microsoft Graph throttling limits](https://learn.microsoft.com/en-us/graph/throttling-limits).

### Meeting transcripts and Planner

With `OnlineMeetings.Read` and `OnlineMeetingTranscript.Read.All` a connector finds a Teams meeting by its join link and reads its transcripts. This works for meetings scheduled in a calendar that have not expired. `OnlineMeetingTranscript.Read.All` always needs admin consent, and the tenant can turn off transcript access for apps. `Tasks.Read` reads the user's Planner plans and tasks and To Do lists. None of them can change anything; to create and change plans, buckets, tasks and To Do lists, use `Tasks.ReadWrite` (see Writing).

:::note[Disconnect]
`weldall connections disconnect my-microsoft` removes the connection from Weldall. To revoke Microsoft access, open [My Apps](https://myapps.microsoft.com) and choose **Manage your application**; permissions an administrator granted can only be removed by an administrator. Either can affect other connections using that app.
:::

## Files in the desktop client

In a desktop client with the Weldall extension, the agent can work with files. An employee asks for a summary of a Word report in OneDrive, and the agent opens the file. Another employee drags a signed PDF into the chat and asks the agent to store it in a SharePoint folder, and the agent uploads it.

**Opening files.** The agent can open Word, Excel, PowerPoint and PDF files from a connection. The extension saves a copy in the chat's working folder, checks that the file starts like the requested type and gives the agent its path to read. The extension removes copies the agent has not changed when it stops.

**Uploading files.** The agent can upload only files the employee attached to the chat, by dragging them in or with the paperclip. It cannot pick other files from the computer. When the client asks to confirm the change, the confirmation lists the files. Uploads work with a connection or a [resource](../service-configuration/), for example to attach a PDF to a record in your own service.

Administrators do not switch these features on separately. The employee needs a connection whose permissions allow the operation: a read permission such as Microsoft `Files.Read` to open files, and a write permission such as `Files.ReadWrite` to upload them (see [Writing](#writing)). An upload to a resource needs the Weldall scope its skill names.

:::note[Limits]

- Through a connection, Weldall transfers at most 10 MB per request, in both directions.
- The agent can open at most 25 MB per file and 100 MB per chat session. Other file types are not supported.
- An upload can be at most 100 MB per file.
- A client that does not report the attached files to the extension cannot upload any file.

:::

## Request limits

Weldall allows **60 requests per connection in each 60-second window**. Once that limit is reached, it returns HTTP `429` before contacting OpenBao or the provider. Requests that pass this check still count if they later fail. This is Weldall's limit; the provider's API limits apply separately. Weldall's `429` carries `Retry-After` in seconds, and every error answer of Weldall names its code in `x-weldall-error`, which a provider's answer never carries.

You can also have up to **10 open, unexpired connection-setup attempts per user**, across all connectors. Each attempt is valid for ten minutes. Cancel unused attempts or wait for them to expire before starting another.

## Credential encryption

Weldall generates a new 32-byte key each time it stores credentials and uses it to encrypt them. It then encrypts this data-encryption key (DEK) with a second key, the key-encryption key (KEK). This is called **envelope encryption**.

PostgreSQL stores only the encrypted credentials and the encrypted DEK. To read the credentials, the DEK is decrypted first, then Weldall uses it to decrypt the credentials. The KEK stays outside the database, so a stolen database backup alone is not enough to read them.

### Manage encryption keys

When you create a connector, you choose where its KEK is managed. You cannot change that choice later, including through the API or IaC. To switch providers, create a new connector and ask users to reconnect their accounts.

- **`LOCAL_ENV` (default):** Set `WELDALL_CONNECTOR_KEK` on the Weldall server to a base64-encoded key made from 32 random bytes, generated independently of your other keys. All `LOCAL_ENV` connectors use this KEK. Keep it unchanged in your secret manager, separate from database backups. Anyone with both the database and the KEK can decrypt these connectors' credentials.
- **`OPENBAO`:** OpenBao manages a separate `aes256-gcm96` Transit key for each connector and creates it on the first encryption request. Weldall calls OpenBao once per write to encrypt the DEK and once per read to decrypt it. You can rotate the Transit key in OpenBao without rewriting stored credentials; they remain readable.

Weldall still encrypts OAuth client secrets with `WELDALL_CREDENTIAL_ENCRYPTION_KEY`, regardless of the envelope provider you choose.

### Set up OpenBao

Set your OpenBao server's address and an access token on the Weldall server:

```dotenv
WELDALL_OPENBAO_HOST=https://openbao.example.com
WELDALL_OPENBAO_TOKEN=...
```

Enable the Transit secrets engine at `transit/` in OpenBao. The token only needs these permissions:

```hcl
path "transit/encrypt/weldall-connector-*" { capabilities = ["create", "update"] }
path "transit/decrypt/weldall-connector-*" { capabilities = ["update"] }
```

Use a renewable token, ideally a [periodic token](https://openbao.org/docs/concepts/tokens/#periodic-tokens). Weldall renews it at startup and then daily, so it stays valid while Weldall runs. Renewal needs the `default` policy or:

```hcl
path "auth/token/renew-self" { capabilities = ["update"] }
```

Weldall logs each renewal with the remaining lifetime (`connector.openbao_token.renewed`) and each failure (`connector.openbao_token.renewal_failed`), and keeps running either way. A token that cannot be renewed keeps working; the failure is then logged once a day. A token that expires while Weldall is stopped must be replaced.

Weldall only needs OpenBao when encrypting or decrypting connection data. If a variable is missing, OpenBao is unreachable, or the token is rejected, that operation fails with HTTP `503`. The error message contains no secrets. Weldall still starts, you can still manage connectors, and `LOCAL_ENV` connectors keep working.

Back up OpenBao as well as PostgreSQL. Weldall does not rotate or delete Transit keys automatically. After deleting a connector, remove its `weldall-connector-*` key in OpenBao yourself once you no longer need it.
