# How obstack is licensed

obstack is open core. The product is open source, the SDKs are under a more
permissive licence so you can put them in your own closed app, and paid features
have a folder of their own.

| Part | Licence |
| --- | --- |
| Everything not listed below ("the core") | [GNU AGPL, version 3 only](LICENSE) (`AGPL-3.0-only`), with the additional permission below |
| `packages/obstack-js` and `packages/obstack-py` | Apache-2.0 ([js](packages/obstack-js/LICENSE), [py](packages/obstack-py/LICENSE)) |
| `deploy/cloudwatch-forwarder`, which runs in your own AWS account | [Apache-2.0](deploy/cloudwatch-forwarder/LICENSE) |
| `demo/`, the sample apps | [Apache-2.0](demo/LICENSE) |
| Any directory named `ee` | [obstack Commercial Licence](ee/LICENSE) |

Copyright (c) 2026 Ziad Ahmed Ahmed Abdelsalam, and the contributors for their
own contributions.

## What this means for you

- **Self-hosting is free**, for a company too. If you change the core and other
  people use your version over a network, the AGPL says you must offer them its
  source.
- **Your own app stays yours.** Adding an SDK to it, or sending it telemetry,
  doesn't put your code under the AGPL.
- **Paid features are in directories named `ee`.** Using them in production needs
  a subscription or a written agreement. The rest of the product works without
  them.

This page is a summary. The licence texts are what counts. The web and ingest
container images carry this page and the AGPL text in `/licences`.

## Additional permission for GSAP

> **Draft: a lawyer should check this section.**

This is an additional permission under section 7 of the GNU AGPL, version 3.

The copyright holders of the obstack core allow anyone to combine the core,
changed or not, with GSAP (the `gsap` package and the plugins in it), and to
run, copy and distribute the result, or offer it over a network. You don't have
to put GSAP under the AGPL to do this, or include GSAP in the source you must
provide. The AGPL still applies to everything else in the result.

This permission covers obstack's code only. It gives you no rights in GSAP,
which stays under [its own licence](https://gsap.com/standard-license), so you
must follow that licence as well. You may remove this permission from your own
copy.

## Third-party software

The packages obstack depends on keep their own licences. The web app serves the
notices of its packages at
[`/third-party-notices.txt`](https://obstack.dev/third-party-notices.txt). Every
build writes that file from the installed packages, with
[this script](apps/web/scripts/third-party-notices.mjs).

One of them, **GSAP, is not open source**. The landing page uses it for
animation, so it is part of the web app's build and its container image. The
AGPL doesn't cover it. Its licence allows use on websites and in web apps free
of charge, for commercial projects too, but it has limits. You may not:

- use it in a no-code tool for building visual animations that competes with
  Webflow's own;
- reverse engineer it to make such a tool;
- remove or change its copyright notices.

That is our reading of the version last changed on 30 May 2025. Read
[the licence itself](https://gsap.com/standard-license) before you rely on it.

GSAP is copyright 2008-2026, GreenSock. All rights reserved. Subject to the
terms at https://gsap.com/standard-license

## Contributing

You keep the copyright in what you contribute. [CLA.md](CLA.md) says how your
contribution is licensed.
