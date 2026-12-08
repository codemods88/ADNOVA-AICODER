/**
 * The chat shows picker captures as user messages because they are useful
 * context, but Retry must only resend a prompt that was actually submitted to
 * the agent.
 */
export interface RetryPromptMessage {
  role: string
  text: string
  source?: 'prompt' | 'picker'
}

export function lastSentPrompt(messages: readonly RetryPromptMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'user' && message.source !== 'picker' && message.text) {
      return message.text
    }
  }
  return null
}
