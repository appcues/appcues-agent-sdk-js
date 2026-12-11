// POST /api/rate { userId, conversationId, answerId, up }: a thumbs up or down on one answer, by the
// id its /api/chat response gave.
import { after } from "next/server";
import { appcues } from "../../../lib/appcues.js";
import { find } from "../../../lib/conversations.js";

export async function POST(req) {
  const { userId, conversationId, answerId, up } = await req.json();
  const ids = [userId, conversationId, answerId].every((value) => typeof value === "string" && value);
  if (!ids || typeof up !== "boolean") {
    return Response.json({ error: "userId, conversationId and answerId are required strings, and up true or false" }, { status: 400 });
  }
  // Only this user's conversation, and only an answer that completed: no other is saved.
  const rated = find(conversationId, userId)?.answers.find((answer) => answer.id === answerId);
  if (!rated) return Response.json({ error: "no such answer in this user's conversation" }, { status: 404 });

  // Listen: the rating, as a score on the trace of the request that produced the answer: this is
  // why each answer keeps its trace id.
  const session = appcues().session(userId, { sessionId: conversationId });
  session.score("user_feedback", { traceId: rated.traceId, source: "user", value: up, label: up ? "up" : "down" });
  after(() => appcues().flush());
  return new Response(null, { status: 204 });
}
