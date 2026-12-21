# API security

Browser mutations must include an allowed `Origin` (or the internal CSRF check
header) and are rejected when the origin is not allowed. Authenticated
server-to-server requests using `Authorization: Bearer ...` or `x-service-token`
are exempt from the CSRF header requirement when they have no browser `Origin`.

This exception does not weaken browser-origin checks and does not apply to
cookie-authenticated requests.
