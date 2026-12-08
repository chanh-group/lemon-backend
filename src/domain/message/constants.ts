/** Stable marker stored in conversation previews; clients localize its display. */
export const ATTACHMENT_PREVIEW_TOKEN = "[attachment]";
/** Stable marker stored in conversation previews; clients localize its display. */
export const MESSAGE_REVOKED_PREVIEW_TOKEN = "[message-revoked]";
/** Stable marker for a story reaction in conversation previews. */
export const STORY_REACTION_PREVIEW_TOKEN = "[story-reaction]";
export const MESSAGE_MAX_BODY_LENGTH = 4000;
/** Truncated body stored in conversation previews (DB `left(m.body, …)` and app-side slice). */
export const MESSAGE_PREVIEW_LENGTH = 80;
export const MESSAGE_MAX_ATTACHMENTS = 10;
/** S3 object-key limit (UTF-8 bytes), shared by message attachments and story media. */
export const OBJECT_KEY_MAX_BYTES = 1024;
export const MESSAGE_FILE_NAME_MAX_LENGTH = 255;
export const MESSAGE_MIME_TYPE_MAX_LENGTH = 255;
export const ATTACHMENT_URL_TTL_SECS = 86400;
/** Wait beyond an issued upload URL's lifetime before confirming object removal. */
export const MESSAGE_CLEANUP_SAFETY_SECS = 60;
export const MESSAGE_CLEANUP_BATCH_SIZE = 100;
export const MESSAGE_CLEANUP_CONCURRENCY = 4;
export const MESSAGE_CLEANUP_MAX_ATTEMPTS = 12;
export const MESSAGE_CLEANUP_LEASE_SECS = 300;
export const MESSAGE_CLEANUP_INTERVAL_MS = 60_000;
export const MESSAGE_CLEANUP_REFERENCE_DELAY_SECS = 3600;
export const MESSAGE_CLEANUP_RETRY_BASE_SECS = 60;
export const MESSAGE_CLEANUP_RETRY_MAX_SECS = 3600;
export const ALLOWED_MESSAGE_REACTIONS = ["👍", "❤️", "😆", "😮", "😢", "😡"] as const;
export type AllowedMessageReaction = (typeof ALLOWED_MESSAGE_REACTIONS)[number];
/** Maximum retained revisions per conversation. Older cursors require a fresh timeline. */
export const MESSAGE_SYNC_RETENTION = 4096;
export const MESSAGE_SYNC_CURSOR_MAX_LENGTH = 128;
