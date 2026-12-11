# Security

Please do not report security vulnerabilities in public issues.

Report them privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. We will acknowledge your report and keep you updated while we investigate and fix it. If you can't use GitHub's form, email security@appcues.com.

## What this SDK sends

The SDK runs on your server and sends data to the Appcues API (`https://otlp.appcues.net` by default, `https://otlp.eu.appcues.net` for EU accounts, set as the `endpoint`) over HTTPS:

- The user and group ids and properties you pass in.
- For each chat turn: the user's message, the reply, model and tool call details, token counts, and your `metadata`.
- With tracing (`spanProcessor` or `startTracing`): by default, the spans with an attribute from the OpenTelemetry GenAI conventions (a `gen_ai.*` key) or a `user.id` or `session.id`, with all their attributes. Those include your agent's prompts and replies, and whatever else your instrumentation puts on them; plain web and database spans aren't sent. `shouldExportSpan` changes the rule, to send less or more: see "What is sent" under Tracing in the README.

Never put secrets or personal data in `metadata`.

Every request carries the app key, which names your account and app. Keep it on your server: never ship it to a browser or a mobile app. The key is never in a failure the SDK builds: a write's 4xx message is passed on as Appcues returned it, with the key removed (Appcues doesn't echo it), and an error thrown by a `fetch` you pass to `init` is passed on as it is.
