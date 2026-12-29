"""Takes what opens something out of the addresses of requests.

A link to a new password, a sign-in code or a key stands after the `?` of an
address. OpenTelemetry hides only the signatures of files in cloud storage, and
0.66 not even those in `url.query`. The Node SDK has the same list of names.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import unquote_plus

# Written as _plain() writes a name.
_OPENS_SOMETHING = frozenset(
    """
    token accesstoken idtoken refreshtoken authtoken csrftoken resettoken invitetoken sessiontoken jwt
    code otp assertion samlrequest samlresponse
    key apikey accesskey secretkey subscriptionkey awsaccesskeyid xamzcredential xamzsecuritytoken
    secret clientsecret password passwd pwd passphrase passcode credential credentials
    auth authorization session sessionid sid
    signature sig hmac xamzsignature xgoogsignature
    """.split()
)


def _plain(name: str) -> str:
    """`api_key`, `api-key`, `apiKey` and `API%5FKEY` are one name."""
    return unquote_plus(name).lower().replace("-", "").replace("_", "")


def _without_secrets(query: str) -> str:
    parts = query.split("&")
    for i, part in enumerate(parts):
        name, _, value = part.partition("=")
        if value and _plain(name) in _OPENS_SOMETHING:
            parts[i] = f"{name}=REDACTED"
    return "&".join(parts)


def hide_secrets(span: Any, _scope: Any) -> None:
    """For FastAPI's instrumentation, which calls it once a request's span has its attributes."""
    for name in ("url.query", "url.full", "http.url", "http.target"):
        # A span that is not recorded has none.
        address = (getattr(span, "attributes", None) or {}).get(name)
        if not isinstance(address, str):
            continue
        before, mark, query = ("", "", address) if name == "url.query" else address.partition("?")
        if query:
            span.set_attribute(name, before + mark + _without_secrets(query))
