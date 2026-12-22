# Security Policy

guardo is an authentication library, so security reports are taken seriously
and handled privately until a fix is released.

## Supported versions

Security fixes are released for the latest `1.x` version only. Please upgrade
to the newest release before reporting, and check that the issue still
reproduces there.

| Version | Supported |
|---------|-----------|
| Latest `1.x` | Yes |
| Older versions | No |

## Reporting a vulnerability

**Please do not open a public issue, pull request or discussion for a security
problem.**

Report it privately through GitHub:

1. Go to the [Security tab](https://github.com/nadun-dilshan/guardo/security)
   of this repository.
2. Click **Report a vulnerability**
   ([direct link](https://github.com/nadun-dilshan/guardo/security/advisories/new)).
3. Fill in the form and submit. Only the maintainers can see the report.

A good report includes:

- the guardo version and the relevant configuration (store, options);
- what an attacker can do, and what they need to know or have beforehand;
- steps or a small script that reproduces the issue, using dummy data only.

Please test against your own local setup - never against a deployment you do
not own.

## What to expect

- **Acknowledgement** within 3 business days.
- **Assessment** within 7 days: whether the report is confirmed, and its
  severity.
- **Fix and disclosure**: confirmed issues are fixed in a private fork,
  released as a patch version, and then published as a
  [GitHub security advisory](https://github.com/nadun-dilshan/guardo/security/advisories)
  with a CVE where appropriate. Please keep the details private until the
  advisory is published.
- **Credit**: reporters are credited in the advisory and the changelog unless
  they prefer to stay anonymous.

## Scope

In scope: the published `guardo` npm package (code under `src/`).

Out of scope: the documentation site, the code under `examples/`,
vulnerabilities in third-party dependencies with no guardo-specific impact
(report those upstream), and issues that require a deliberately insecure
configuration such as `otp.exposeCode` enabled in production.
