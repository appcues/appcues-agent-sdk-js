# Contributing

Thanks for helping improve the Appcues agent SDK. Here are a few guidelines.

## Before you start

Open an issue before a large change or anything that changes the public API, so we can agree on the approach first. This SDK has sibling SDKs in [Python](https://github.com/appcues/appcues-agent-sdk-python) and [Elixir](https://github.com/appcues/appcues-agent-sdk-elixir) that send exactly the same requests. A behavior change usually has to land in all three, so the maintainers coordinate those.

Keep pull requests small: one feature or fix each.

## Getting started

```bash
git clone https://github.com/appcues/appcues-agent-sdk-js.git
cd appcues-agent-sdk-js
npm install
```

## Before you open a pull request

```bash
npm test
```

- Add tests for new behavior. A bug fix should come with a test that fails without it.
- Update the README when the public API or behavior changes.
- Add a line under **Unreleased** in `CHANGELOG.md`.
- Write commit messages in the imperative mood ("Add retry for activity posts").

Never rename an event or attribute the SDK sends without calling it out: Appcues analytics reads them.

## Review

A maintainer must approve each pull request, and all checks must pass. Changes to what the SDK sends get the closest review.

## Releasing (maintainers)

Releases are made from your machine with `scripts/release.sh`. You need to be logged in to npm as a member of the Appcues npm org (`npm login`) and to GitHub (`gh auth login`), on an up-to-date `main` with a clean tree, and to have this release's notes under **Unreleased** in `CHANGELOG.md`.

```sh
./scripts/release.sh 0.2.0
```

After you confirm, it runs the tests, sets the version in `package.json` and `src/version.ts` (the User-Agent), moves the **Unreleased** notes under the version, commits that, publishes to npm, then pushes the commit to `main` and creates the GitHub release and tag `0.2.0` with those notes. If the publish fails, nothing is pushed. A version like `0.2.0-rc.1` is marked a prerelease and published under npm's `next` tag. Until the first release, `package.json` says `0.0.0`, so the first one is `./scripts/release.sh 0.1.0`.
