# How obstack is licensed

obstack is open core. The product and the SDKs are open source, and paid features
have a folder of their own.

| Part | Licence |
| --- | --- |
| Everything not listed below ("the core") | [MIT](LICENSE) |
| `packages/obstack-js` and `packages/obstack-py` | Apache-2.0 ([js](packages/obstack-js/LICENSE), [py](packages/obstack-py/LICENSE)) |
| `deploy/cloudwatch-forwarder`, which runs in your own AWS account | [Apache-2.0](deploy/cloudwatch-forwarder/LICENSE) |
| `demo/`, the sample apps | [Apache-2.0](demo/LICENSE) |
| Any directory named `ee` | [obstack Commercial Licence](ee/LICENSE) |

Copyright (c) 2026 Ziad Ahmed Ahmed Abdelsalam, and the contributors for their
own contributions.

Until 28 December 2026 the core was under the GNU AGPL, version 3. If you have a
copy from before that day, you may keep using it under that licence.

## What this means for you

- **Self-hosting is free**, for a company too.
- **You can change the core, build on it and sell what you make**, also in a closed
  product. Keep the copyright notice and the licence text with it.
- **Your own app stays yours.** Adding an SDK to it, or sending telemetry from it,
  changes nothing about its licence.
- **Paid features are in directories named `ee`.** Using them in production needs
  a subscription or a written agreement. The rest of the product works without
  them.

This page is a summary. The licence texts are what counts. The web and ingest
container images carry this page and the MIT licence in `/licences`.

## Third-party software

The packages obstack depends on keep their own licences. The web app serves the
notices of its packages at
[`/third-party-notices.txt`](https://obstack.dev/third-party-notices.txt). Every
build writes that file from the installed packages, with
[this script](apps/web/scripts/third-party-notices.mjs).

One of them, **GSAP, is not open source**. The landing page uses it for
animation, so it is part of the web app's build and its container image. The MIT
licence doesn't cover it. Its own licence allows use on websites and in web apps
free of charge, for commercial projects too, but it has limits. You may not:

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
