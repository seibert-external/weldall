---
"@weldall/weldall": minor
"@weldall/cli": minor
---

Mirror automations: resources accept `automationDiscoveryEnabled` in IaC. Weldall then reads the resource's automation catalog with its other catalogs and shows the automations a person may see through one of their scopes on the new Automations page and in `GET /api/me/automations`. Weldall runs none of them.
