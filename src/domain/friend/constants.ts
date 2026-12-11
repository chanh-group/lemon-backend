export const RELATIONSHIP_RATE_LIMIT = {
  WINDOW_SECS: 60,
  MUTATION: { action: "contact-mutation", userMax: 30, ipMax: 120 },
  READ: { action: "contact-read", userMax: 60, ipMax: 180 },
} as const;

export const CONTACT_PAIR_LOCK_NAMESPACE = "contact-pair:";
