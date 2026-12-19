/**
 * The text Claude gets when the person declines a tool call by sending a message instead of pressing Decline ("decline
 * and redirect"): their words ride with the refusal, so Claude reads a redirect rather than a bare "no" and doesn't
 * conclude the person refused the idea itself.
 * @param feedback what the person sent ('' or undefined for a plain Decline)
 * @param fallback the plain refusal used without feedback
 * @returns the deny message
 */
export function declineMessage(feedback: string | undefined, fallback: string): string {
    const text = feedback?.trim();
    return text ? `The user declined this tool call and said:\n${text}` : fallback;
}
