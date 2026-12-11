// The conversations, as your app would keep them in its database: in memory here, so a restart
// forgets them. Each holds its user, the model's messages, Appcues' state, and each completed answer
// with its id and the trace it came from, for rating it later. `messages` is the model's history, not what a chat UI shows: it
// holds Appcues' system messages and tool calls too.
//
// The routes take `userId` and `conversationId` from the request body to keep the example short. A
// real app takes them from its auth (the signed-in user, and a conversation that user owns), never
// from the body, which any caller can set.
const conversations = new Map();

/** A user's conversation, started on first use; null if it belongs to another user. @param {string} id @param {string} userId */
export function conversation(id, userId) {
  if (!conversations.has(id)) conversations.set(id, { id, userId, messages: [], state: null, answers: [], answering: false });
  return find(id, userId);
}

/** A user's existing conversation; null if there's none with that id, or it's another user's. @param {string} id @param {string} userId */
export function find(id, userId) {
  const found = conversations.get(id);
  return found && found.userId === userId ? found : null;
}
