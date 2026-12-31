---
"@weldall/weldall": patch
---

Opening the sign-in approval page without being signed in now leads to the login page and then back to the same request. Before, approving there failed with a message about a missing `weldall:login` scope, even for people who have it.
