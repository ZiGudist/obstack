"""Takes what opens something out of the addresses of requests.

A link to a new password, a sign-in code or a key stands after the `?` of an
address. OpenTelemetry hides only the signatures of files in cloud storage, and
0.66 not even those in `url.query`. The Node SDK has the same list of names.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import unquote_plus

# Written as _plain() writes a name.
_OPENS_SOMETHING = frozenset(
    """
    jwt otp assertion samlrequest samlresponse
    code authcode authorizationcode verificationcode confirmationcode invitecode invitationcode resetcode logincode securitycode
    key pin xamzcredential
    pwd passphrase passcode credential credentials
    auth authorization session sessionid sid sig hmac
    """.split()
)
# And every name that ends so: `reset_password_token`, `client_secret`, `X-Amz-Signature`, `X-Api-Key`.
_ENDS_SO = tuple(
    """
    token secret password passwd signature
    apikey accesskey accesskeyid secretkey privatekey authkey licensekey subscriptionkey
    """.split()
)
# What stands before `@sha256:` is the name of an image. A value ends before `\u0026` and `\"` as well. That is looked for
# ahead of each letter, because a choice for every letter is remembered, and a long value would take a gigabyte.
_LOGIN = re.compile(r"""(:(?://|\\/\\/))[^\s/?#"'<>]+@(?!sha256:)""")
_IN_WORDS = re.compile(
    r"""(&amp;|\\u0026|[?&#])((?:[^\s?&#="'<>\\]|\\(?!u0026)){1,200})=(?!\\(?:u0026|["']))[^\s?&#"'<>]+?(?=\\(?:u0026|["'])|[\s?&#"'<>]|\Z)"""
)


def _plain(name: str) -> str:
    """`api_key`, `api-key`, `apiKey`, `api[key]` and `API%5FKEY` are one name."""
    return re.sub(r"[^a-z0-9]", "", unquote_plus(name).lower())


def _opens_something(name: str) -> bool:
    return _plain(name) in _OPENS_SOMETHING or _plain(name).endswith(_ENDS_SO)


def clean_text(text: str) -> str:
    """The same in an error or a log line, which often says for which address it is.

    There an address can hold a login as well, `postgres://name:password@host`, and
    it can be written for a page or as JSON.
    """
    text = _LOGIN.sub(r"\1REDACTED@", text)
    return _IN_WORDS.sub(lambda m: f"{m[1]}{m[2]}=REDACTED" if _opens_something(m[2]) else m[0], text)


def _without_secrets(query: str) -> str:
    parts = query.split("&")
    for i, part in enumerate(parts):
        name, _, value = part.partition("=")
        if value and _opens_something(name):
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
