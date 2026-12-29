# Security

obstack stores prompts, answers and logs from other people's software, so we take
security reports seriously. Thank you for looking.

## Report a problem privately

**Please don't open a public issue, pull request or discussion for a security
problem.** That would show it to everyone before there is a fix.

Use GitHub's private form:
**[Report a vulnerability](https://github.com/ZiGudist/obstack/security/advisories/new)**.
You can also find it on the repository's **Security** tab. Only you and the
maintainers can see what you write there.

If the form isn't available, write to the address on our
[contact page](https://obstack.dev/contact) that you'd like to report a security
problem, and we'll arrange a private way to talk.

## What to include

- What an attacker could do, and what they would need first.
- The steps to reproduce it, as small as you can make them.
- Where it is: the cloud version, your own installation (which commit or image,
  and which way of installing), or an SDK and its version.
- A suggested fix, if you have one.

Please remove real API keys and other people's data from what you send.

## What happens next

A maintainer reads the report, tries to reproduce it, and answers you in the same
private thread. If it is confirmed, we work on a fix and tell you when it is out.
Tell us whether you'd like to be named. This is a small project, so we don't
promise a response time, and we don't pay for reports.

## Which versions get fixes

Fixes go to the newest code on `master`. There are no older release lines that
get separate fixes. If you run a copy or use an SDK, nobody writes to you about one:
press **Watch**, **Custom**, and choose **Security alerts** and **Releases** on GitHub.

## Testing safely

Test on your own installation. If you test the cloud version, use only your own
account and workspace, don't open other people's data, and don't slow the service
down for others. If you come across someone else's data by accident, stop and
tell us.

## Already known

- `ok_dev_local` is an API key printed in this repository on purpose. It lets the
  development stack in `deploy/compose` work without setup, and so do the
  passwords there. An installation made with `deploy/self-host` makes its own
  passwords and refuses the key. On anything else people can reach over a network,
  revoke the key and change the passwords. If you find an official obstack service
  or a `deploy/self-host` installation that accepts the key, please do report it.
- [What obstack does not do](https://obstack.dev/docs/what-obstack-does-not-do)
  lists known gaps. For example, email addresses aren't verified.
