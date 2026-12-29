#!/usr/bin/env bash
# CI: runs each example through chat.txt against the stubs (no keys, no network) and checks the
# flow: context, a tool load and a track, the app's own tool, the score, the trace export, and no
# Appcues errors. In the exported spans: the user and the conversation, the score on a trace that
# carries them, and none of the SDK's own requests. Then each runs with no Appcues key, as a
# disabled client: it still answers, and nothing reaches Appcues.
set -euo pipefail
cd "$(dirname "$0")"

# Every APPCUES_*, OPENAI_* and ANTHROPIC_* variable in this shell, as `env -u` options: each run
# drops them all, so no key, base URL or endpoint reaches an example.
unset_services() { compgen -e | grep -E '^(APPCUES|OPENAI|ANTHROPIC)_' | sed 's/^/-u /' || true; }

# Runs an example against the stubs with the given input, prints what it printed, and fails the
# script if it exited non-zero or didn't use the stub model and the Appcues stub. The keys are then
# set empty, not left unset: an example's .env doesn't override a variable that is set, so the stubs
# stand in even where a developer has a .env with real keys.
run() {
  local status=0
  # shellcheck disable=SC2046 # one word per option
  output=$(cd "$1" && env $(unset_services) OPENAI_API_KEY= ANTHROPIC_API_KEY= APPCUES_APP_KEY= STUB_LOG=1 node index.js < "$2" 2>&1) || status=$?
  echo "$output"
  [ "$status" -eq 0 ] || { echo "FAIL $1: exited with $status"; exit 1; }
  grep -qE '^model: stub .*Appcues: stub ' <<< "$output" || { echo "FAIL $1: didn't run on the stub model and the Appcues stub"; exit 1; }
}

# The exported spans, as the stub logs them: a span carries user.id and session.id, the score's
# trace is one of those spans' traces, and no span is one of the SDK's own requests to Appcues.
# $1 names the example; $2 is the log.
check_spans() {
  local trace
  grep -qE '^\[stub\] span .*user\.id=example-user session\.id=[^ ]+' <<< "$2" || { echo "FAIL $1: no span carries user.id and session.id"; exit 1; }
  trace=$(grep -oE 'agent/score user_feedback trace=[0-9a-f]{32}' <<< "$2" | head -1 | sed 's/.*trace=//')
  [ -n "$trace" ] || { echo "FAIL $1: the score has no trace id"; exit 1; }
  grep -qE "^\[stub\] span trace=$trace user\.id=example-user " <<< "$2" || { echo "FAIL $1: the score's trace $trace has no span with the user"; exit 1; }
  if grep -qE '^\[stub\] span .*url=[^ ]*/appcues/' <<< "$2"; then echo "FAIL $1: one of the SDK's own requests was sent as a span"; exit 1; fi
}

for example in openai anthropic vercel-ai; do
  echo "== $example"
  run "$example" ../chat.txt
  for expected in \
    "/appcues/v1/agent/context" \
    "The Appcues tool answered: Snow reports" \
    "The check_hours tool answered: The travel desk is open 9am to 5pm on Saturday." \
    "The Appcues tool answered: Tracked answer_disputed" \
    "/appcues/v1/agent/score user_feedback" \
    "/appcues/v1/traces"; do
    grep -qF "$expected" <<< "$output" || { echo "FAIL $example: no \"$expected\""; exit 1; }
  done
  if grep -qF "[appcues]" <<< "$output"; then echo "FAIL $example: an Appcues error"; exit 1; fi
  # The first turn's context carries the user's properties, for its targeting, and later turns' don't.
  first=$(grep -E '^\[stub\] context (properties|gave)' <<< "$output" | head -1)
  [ "$first" = '[stub] context properties {"plan":"pro","favoriteActivity":"skiing"}' ] || { echo "FAIL $example: the first context didn't carry the properties ($first)"; exit 1; }
  [ "$(grep -c '^\[stub\] context properties' <<< "$output")" = 1 ] || { echo "FAIL $example: properties went with more than the first context"; exit 1; }
  check_spans "$example" "$output"
  if [ "$example" = vercel-ai ]; then vercel_output=$output; fi
done
# Vercel AI goes out of the box: no SDK turn span (named just invoke_agent), and the user and the
# conversation are on the example's own span around each reply, which the AI SDK's spans join.
if grep -qE '^\[stub\] span .* name=invoke_agent$' <<< "$vercel_output"; then echo "FAIL vercel-ai: an SDK turn was sent"; exit 1; fi
grep -qE '^\[stub\] span .*user\.id=example-user .* name=chat request$' <<< "$vercel_output" || { echo "FAIL vercel-ai: no chat request span with the user"; exit 1; }
# A reply cut off partway through a tool call runs no tool and isn't numbered for rating; the
# next answer is number 1. Appcues gives no item twice in a conversation, and the model still
# has the context's text (Anthropic: carried to the next turn, since the cut-off turn kept nothing).
for example in openai anthropic; do
  echo "== $example, cut off"
  run "$example" <(printf 'Please get cut off.\nHi again!\n')
  if grep -qF "The check_hours tool answered" <<< "$output"; then echo "FAIL $example: a cut-off tool call ran"; exit 1; fi
  grep -qF "not rated]" <<< "$output" || { echo "FAIL $example: the cut-off reply wasn't marked as not rated"; exit 1; }
  grep -qF '[1] (stub model) You said "Hi again!". I'"'"'m answering with Appcues context' <<< "$output" || { echo "FAIL $example: the turn after a cut-off one wasn't answer 1 with the context"; exit 1; }
  [ "$(grep -F "context gave" <<< "$output" | tr '\n' ' ')" = "[stub] context gave 2 items [stub] context gave 0 items " ] || { echo "FAIL $example: Appcues' items weren't given once"; exit 1; }
done
# Vercel AI: a stream that fails partway printed partial text, but isn't kept or numbered; the next
# answer is number 1, with the context the failed reply was given.
echo "== vercel-ai, fail partway"
run vercel-ai <(printf 'Please fail partway.\nHi again!\n')
grep -qF "[incomplete (error): not kept]" <<< "$output" || { echo "FAIL vercel-ai: the failed reply wasn't marked as not kept"; exit 1; }
grep -qF 'I'"'"'m answering with Appcues context in my instructions. [1]' <<< "$output" || { echo "FAIL vercel-ai: the reply after a failed one wasn't answer 1 with the context"; exit 1; }

# A tool call with bad arguments fails its span and goes back to the model as an error; the turn
# and the chat go on.
for example in openai anthropic; do
  echo "== $example, garbled tool call"
  run "$example" <(printf 'Check the hours, garbled.\nHi again!\n')
  grep -qF "The check_hours tool answered: check_hours failed:" <<< "$output" || { echo "FAIL $example: the bad tool call didn't go back to the model as an error"; exit 1; }
  grep -qF '"Hi again!"' <<< "$output" || { echo "FAIL $example: the chat didn't go on after the bad tool call"; exit 1; }
done

# With no Appcues key at all, the SDK gives a disabled client, silently: each example still answers
# on the stub model, without Appcues' context, prints no Appcues line, and nothing reaches Appcues
# (its endpoint is still the stub).
for example in openai anthropic vercel-ai; do
  echo "== $example, no Appcues key"
  status=0
  # shellcheck disable=SC2046 # one word per option
  output=$(cd "$example" && env $(unset_services) OPENAI_API_KEY= ANTHROPIC_API_KEY= APPCUES_APP_KEY= STUB_NO_APPCUES_KEY=1 STUB_LOG=1 node index.js < ../chat.txt 2>&1) || status=$?
  echo "$output"
  [ "$status" -eq 0 ] || { echo "FAIL $example (no key): exited with $status"; exit 1; }
  grep -qE '^model: stub .*Appcues: no key ' <<< "$output" || { echo "FAIL $example (no key): didn't run on the stub model with no Appcues key"; exit 1; }
  [ "$(grep -cF "answering without Appcues context" <<< "$output")" -ge 2 ] || { echo "FAIL $example (no key): the model didn't answer"; exit 1; }
  if grep -qE '^\[stub\] (POST|GET) /appcues/' <<< "$output"; then echo "FAIL $example (no key): a request reached Appcues"; exit 1; fi
  if grep -qF '[@appcues/agent-sdk]' <<< "$output"; then echo "FAIL $example (no key): the SDK printed a line"; exit 1; fi
done

echo "All examples passed."
