#!/usr/bin/env bash
# CI: builds the app, starts it against the stubs (no keys, no network), runs one conversation
# through /api/chat and rates an answer by its id through /api/rate, then a timed-out, a failed
# and a dropped stream, checks no tool data reaches the browser, and checks what reached the stubs:
# the requests, and the exported spans (the user and the conversation on each chat request, the
# score on that request's trace with its model calls, and no plain web or HTTP span). Last, it
# restarts with no Appcues key, as a disabled client: it still answers, and nothing reaches Appcues.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-3917}"
log=$(mktemp)
ids=$(mktemp) # each completed answer's id, from its stream's finish part, in order
NEXT_TELEMETRY_DISABLED=1 npx next build > /dev/null
# Every APPCUES_*, OPENAI_* and ANTHROPIC_* variable is dropped, then the keys set empty (an empty
# key isn't overridden by a .env), so the app runs only on the stubs.
# shellcheck disable=SC2046 # one word per option
env $(compgen -e | grep -E '^(APPCUES|OPENAI|ANTHROPIC)_' | sed 's/^/-u /' || true) OPENAI_API_KEY= ANTHROPIC_API_KEY= APPCUES_APP_KEY= \
  MODEL_TIMEOUT_MS=1500 STUB_LOG=1 NEXT_TELEMETRY_DISABLED=1 PORT="$PORT" node scripts/with-stubs.js start > "$log" 2>&1 &
server=$!
trap 'kill "$server" 2> /dev/null || true; rm -f "$log" "$ids" "$streams"' EXIT
for _ in $(seq 1 60); do curl -s -o /dev/null "localhost:$PORT/" && break; sleep 0.5; done
# Nothing is sent unless the app runs on the stub model and the Appcues stub.
grep -qE '^model: stub .*Appcues: stub ' "$log" || { echo "FAIL nextjs: didn't start on the stub model and the Appcues stub"; cat "$log"; exit 1; }

# Each answer's raw stream, for the checks on what reaches the browser.
streams=$(mktemp)
# Reads an answer's UI message stream (server-sent events) from stdin: prints its text, then a line
# "answer id: <id>" from its finish part, or "answer error: <text>" from an error part (each only if
# present), and fails if the stream has no finish part.
read_answer() {
  node -e '
    let input = "";
    process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
      let text = "", id, error, finished = false;
      for (const line of input.split("\n")) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        const part = JSON.parse(line.slice(6));
        if (part.type === "text-delta") text += part.delta;
        if (part.type === "error") error = part.errorText;
        if (part.type === "finish") (finished = true), (id = part.messageMetadata?.answerId);
      }
      console.log(text);
      if (id) console.log(`answer id: ${id}`);
      if (error) console.log(`answer error: ${error}`);
      process.exit(finished ? 0 : 1);
    });'
}
# One message; a completed answer, with an id (kept in $ids) and no error.
chat() {
  local answer
  answer=$(curl -sfN -X POST "localhost:$PORT/api/chat" -H 'content-type: application/json' \
    -d "{\"userId\":\"example-user\",\"conversationId\":\"$1\",\"message\":\"$2\"}" | tee -a "$streams" | read_answer) || return
  echo "$answer"
  ! grep -q '^answer error: ' <<< "$answer" || return
  grep '^answer id: ' <<< "$answer" | cut -d' ' -f3 >> "$ids"
  grep -q '^answer id: ' <<< "$answer"
}
output=$(
  chat c1 "Hi! What can you help me with?" &&
    chat c1 "I'm planning a ski trip to the mountains next month. Any tips?" &&
    chat c1 "What are the travel desk's hours on Saturday?" &&
    chat c1 "That's wrong, the resort is closed in March."
) || { echo "$output"; echo "FAIL nextjs: a chat request failed"; cat "$log"; exit 1; }
echo "$output"
# Tool data stays on the server: the streams carry no tool part, and the Appcues tool's loaded text
# appears in none of their parts but the answer's own text (the stub model quotes it in its answer).
leaks=$(node -e '
  let input = "";
  process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
    for (const line of input.split("\n")) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const part = JSON.parse(line.slice(6));
      if (part.type.startsWith("tool-") || (part.type !== "text-delta" && line.includes("Snow reports"))) console.log(line);
    }
  });' < "$streams")
[ -z "$leaks" ] || { echo "FAIL nextjs: tool data reached the browser:"; echo "$leaks" | head -5; exit 1; }
# The properties go with each context request, for its targeting.
grep -qF '[stub] context properties {"plan":"pro"}' "$log" || { echo "FAIL nextjs: context didn't carry the properties"; exit 1; }
answer2=$(sed -n 2p "$ids")
[ -n "$answer2" ] || { echo "FAIL nextjs: the second answer had no id"; exit 1; }
curl -sf -X POST "localhost:$PORT/api/rate" -H 'content-type: application/json' \
  -d "{\"userId\":\"example-user\",\"conversationId\":\"c1\",\"answerId\":\"$answer2\",\"up\":true}"
# Bad input is refused with a 400 and doesn't block the conversation: a valid request still answers.
bad=$(curl -s -o /dev/null -w '%{http_code}' -X POST "localhost:$PORT/api/chat" -H 'content-type: application/json' \
  -d '{"userId":7,"conversationId":"c2","message":"Hi"}')
[ "$bad" = 400 ] || { echo "FAIL nextjs: a numeric userId got $bad, not 400"; exit 1; }
chat c2 "Hi again" > /dev/null || { echo "FAIL nextjs: the conversation after a bad request didn't answer"; exit 1; }
# A stalled model stream times out, and the conversation answers again. Appcues' state and the
# context's text were saved when context returned: the next turn is given no item twice, and the
# model still has the text.
hung=$(curl -sN --max-time 10 -X POST "localhost:$PORT/api/chat" -H 'content-type: application/json' \
  -d '{"userId":"example-user","conversationId":"c3","message":"Please hang"}' | read_answer) || { echo "FAIL nextjs: the timed-out stream didn't end with a finish part"; exit 1; }
grep -q '^answer error: ' <<< "$hung" || { echo "FAIL nextjs: the timed-out stream didn't say it failed ($hung)"; exit 1; }
if grep -q '^answer id: ' <<< "$hung"; then echo "FAIL nextjs: the timed-out stream gave an answer id"; exit 1; fi
after=$(chat c3 "Hello after the timeout") || { echo "FAIL nextjs: the conversation after a timed-out turn didn't answer"; exit 1; }
gave=$(grep -F "context gave" "$log" | tail -2 | tr '\n' ' ')
[ "$gave" = "[stub] context gave 2 items [stub] context gave 0 items " ] || { echo "FAIL nextjs: the timed-out turn lost Appcues' state ($gave)"; exit 1; }
grep -qF "answering with Appcues context" <<< "$after" || { echo "FAIL nextjs: the timed-out turn lost the context's text"; exit 1; }
# A stream that fails partway sends partial text, then says it failed, with no answer id: the
# answer isn't saved, and the conversation answers again.
partial=$(curl -sN -X POST "localhost:$PORT/api/chat" -H 'content-type: application/json' \
  -d '{"userId":"example-user","conversationId":"c4","message":"Please fail partway"}' | read_answer) || { echo "FAIL nextjs: the failing stream didn't end with a finish part"; exit 1; }
echo "$partial"
grep -qF "(stub model)" <<< "$partial" || { echo "FAIL nextjs: the failing stream sent no partial text"; exit 1; }
grep -q '^answer error: ' <<< "$partial" || { echo "FAIL nextjs: the failing stream didn't say it failed"; exit 1; }
if grep -q '^answer id: ' <<< "$partial"; then echo "FAIL nextjs: the failing stream gave an answer id"; exit 1; fi
sleep 0.5 # the answer is saved, or not, once the stream has settled
chat c4 "Hello after the failure" > /dev/null || { echo "FAIL nextjs: the conversation after a failed stream didn't answer"; exit 1; }
# An upstream disconnect partway: partial text, then an error part, and still a finish part, with
# no answer id.
dropped=$(curl -sN -X POST "localhost:$PORT/api/chat" -H 'content-type: application/json' \
  -d '{"userId":"example-user","conversationId":"c5","message":"Please drop"}' | read_answer) || { echo "FAIL nextjs: the dropped stream didn't end with a finish part ($dropped)"; exit 1; }
grep -q '^answer error: ' <<< "$dropped" || { echo "FAIL nextjs: the dropped stream didn't say it failed"; exit 1; }
if grep -q '^answer id: ' <<< "$dropped"; then echo "FAIL nextjs: the dropped stream gave an answer id"; exit 1; fi
sleep 0.5
chat c5 "Hello again" > /dev/null || { echo "FAIL nextjs: the conversation after a dropped stream didn't answer"; exit 1; }

# Ratings: bad ids are refused, and another user's conversation is not found.
status() { curl -s -o /dev/null -w '%{http_code}' -X POST "localhost:$PORT/api/rate" -H 'content-type: application/json' -d "$1"; }
[ "$(status '{"userId":"example-user","conversationId":7,"answerId":"a","up":true}')" = 400 ] || { echo "FAIL nextjs: a numeric conversationId wasn't refused"; exit 1; }
[ "$(status '{"userId":"example-user","conversationId":"c1","answer":2,"up":true}')" = 400 ] || { echo "FAIL nextjs: a rating by number, not id, wasn't refused"; exit 1; }
[ "$(status "{\"userId\":\"someone-else\",\"conversationId\":\"c1\",\"answerId\":\"$answer2\",\"up\":true}")" = 404 ] || { echo "FAIL nextjs: another user's conversation was found"; exit 1; }
sleep 1 # the flush runs after the response
cat "$log"

for expected in \
  "Appcues context in my instructions" \
  "The Appcues tool answered: Snow reports" \
  "The check_hours tool answered: The travel desk is open 9am to 5pm on Saturday." \
  "The Appcues tool answered: Tracked answer_disputed"; do
  grep -qF "$expected" <<< "$output" || { echo "FAIL nextjs: no \"$expected\""; exit 1; }
done
for expected in "/appcues/v1/agent/context" "/appcues/v1/agent/score user_feedback" "/appcues/v1/traces"; do
  grep -qF "$expected" "$log" || { echo "FAIL nextjs: no \"$expected\""; exit 1; }
done
if grep -qF "[appcues]" "$log"; then echo "FAIL nextjs: an Appcues error"; exit 1; fi

# The spans. The app has no turn code: no SDK turn span (named just invoke_agent) is sent.
if grep -qE '^\[stub\] span .* name=invoke_agent$' "$log"; then echo "FAIL nextjs: an SDK turn was sent"; exit 1; fi
# Every conversation's requests carry their user and conversation.
for conversation in c1 c2 c3; do
  grep -qE "^\[stub\] span .*user\.id=example-user session\.id=$conversation " "$log" || { echo "FAIL nextjs: no span carries $conversation's user and conversation"; exit 1; }
done
# The rating scores the trace of the request that produced the second answer, the one that carries the user.
trace=$(grep -oE 'agent/score user_feedback trace=[0-9a-f]{32}' "$log" | head -1 | sed 's/.*trace=//')
[ -n "$trace" ] || { echo "FAIL nextjs: the score has no trace id"; exit 1; }
grep -qE "^\[stub\] span trace=$trace user\.id=example-user session\.id=c1 " "$log" || { echo "FAIL nextjs: the score's trace $trace has no span with c1's user"; exit 1; }
grep -qE "^\[stub\] span trace=$trace .*name=chat gpt-6-luna$" "$log" || { echo "FAIL nextjs: the score's trace $trace has no model call"; exit 1; }
# The default sends the AI SDK's spans and the span that names the user, and nothing else: no
# Next.js request span without the user, and no HTTP span (the model's calls, or the SDK's own).
others=$(grep -E '^\[stub\] span ' "$log" | grep -vE ' user\.id=example-user ' | grep -vE ' name=(chat gpt-6-luna|execute_tool .+|invoke_agent gpt-6-luna|step [0-9]+)$' || true)
[ -z "$others" ] || { echo "FAIL nextjs: spans beyond the default were sent:"; echo "$others"; exit 1; }
if grep -qE '^\[stub\] span .*url=' "$log"; then echo "FAIL nextjs: an HTTP span was sent"; exit 1; fi
# With no Appcues key at all, the SDK gives a disabled client, silently: the app still answers on the
# stub model, a rating is still accepted, no Appcues line is printed, and nothing reaches Appcues
# (its endpoint is still the stub).
kill "$server" 2> /dev/null || true
wait "$server" 2> /dev/null || true
: > "$log"
# shellcheck disable=SC2046 # one word per option
env $(compgen -e | grep -E '^(APPCUES|OPENAI|ANTHROPIC)_' | sed 's/^/-u /' || true) OPENAI_API_KEY= ANTHROPIC_API_KEY= APPCUES_APP_KEY= \
  STUB_NO_APPCUES_KEY=1 STUB_LOG=1 NEXT_TELEMETRY_DISABLED=1 PORT="$PORT" node scripts/with-stubs.js start > "$log" 2>&1 &
server=$!
for _ in $(seq 1 60); do curl -s -o /dev/null "localhost:$PORT/" && break; sleep 0.5; done
grep -qE '^model: stub .*Appcues: no key ' "$log" || { echo "FAIL nextjs (no key): didn't start on the stub model with no Appcues key"; cat "$log"; exit 1; }
: > "$ids"
reply=$(chat n1 "Hi! What can you help me with?") || { echo "FAIL nextjs (no key): the chat request failed"; cat "$log"; exit 1; }
grep -qF "answering without Appcues context" <<< "$reply" || { echo "FAIL nextjs (no key): the model didn't answer ($reply)"; exit 1; }
[ "$(status "{\"userId\":\"example-user\",\"conversationId\":\"n1\",\"answerId\":\"$(head -1 "$ids")\",\"up\":true}")" = 204 ] || { echo "FAIL nextjs (no key): the rating wasn't accepted"; exit 1; }
sleep 1 # the flush runs after the response
cat "$log"
if grep -qE '^\[stub\] (POST|GET) /appcues/' "$log"; then echo "FAIL nextjs (no key): a request reached Appcues"; exit 1; fi
if grep -qF '[@appcues/agent-sdk]' "$log"; then echo "FAIL nextjs (no key): the SDK printed a line"; exit 1; fi
echo "nextjs passed."
