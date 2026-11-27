/**
 * `@heyo-sh/heyo-crm/webhooks`.
 *
 * `verifySignature` is what the SaaS calls on receipt. It is exported from
 * the same module that signs, so a receiver and the sender can never
 * disagree about what was signed. `WebhookPayload` is the shape it then
 * reads.
 */
export { signatureHeader, signPayload, verifySignature } from "./webhooks/sign";
export type * from "./types/events";
export type * from "./types/webhooks";
