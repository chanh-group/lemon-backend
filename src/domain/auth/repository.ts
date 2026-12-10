export const AUTH_SESSION_REPOSITORY = Symbol("AUTH_SESSION_REPOSITORY");

export interface AuthSessionRepository {
  create(userId: string, sessionId: string, expiresAt: Date, authVersion: number): Promise<boolean>;
  isActive(userId: string, sessionId: string): Promise<boolean>;
  findAuthState(
    userId: string,
    sessionId: string,
  ): Promise<{ isActive: boolean; authVersion: number; sessionActive: boolean } | null>;
  extend(userId: string, sessionId: string, expiresAt: Date): Promise<boolean>;
  revoke(userId: string, sessionId: string): Promise<void>;
  revokeAll(userId: string): Promise<void>;
  revokeVersion(userId: string, authVersion: number): Promise<boolean>;
  purgeExpired(limit: number): Promise<number>;
}
