---
"@weldall/weldall": minor
---

Connection leases for Microsoft 365 move onto a list of writes, as for Google and Jira and Confluence: sending a mail, now with each recipient a plain address and no name, and creating an event in the person's own calendar. A write's body is held to the confirmed template, so subject and text are fixed or computed places shown on the confirmation page, and a run sends to exactly the recipients of one template; a stored mail call without templates is refused. The code `lease_recipient_denied` is gone: a mail to other recipients answers `lease_call_denied`.
