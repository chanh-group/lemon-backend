import { customType, timestamp, uuid } from "drizzle-orm/pg-core";
import { v7 as uuidv7 } from "uuid";
import { publicAvatarUrl, storedAvatarRef } from "./storage/avatar.js";

export const citext = customType<{ data: string }>({
  dataType() {
    return "citext";
  },
});

// Stored avatar references are origin-free (relative path or data: URL), so reads rebuild
// the absolute URL from API_PUBLIC_URL and a domain change does not break existing rows.
export const avatarUrlColumn = customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  fromDriver: publicAvatarUrl,
  toDriver: storedAvatarRef,
});

export const created = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" }).defaultNow().notNull();

export const updated = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" }).defaultNow().notNull();

export const uuidV7 = (name: string) => uuid(name).$defaultFn(() => uuidv7());
