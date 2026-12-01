export interface PresignGetParams {
  objectKey: string;
  fileName?: string;
  disposition?: "inline" | "attachment";
  mimeType?: string;
  expiresInSecs?: number;
}

export interface StorageService {
  presignPut(params: {
    objectKey: string;
    mimeType: string;
    contentLength?: number;
  }): Promise<{ uploadUrl: string }>;
  presignGet(params: PresignGetParams): Promise<{ downloadUrl: string }>;
  putObject(params: {
    objectKey: string;
    body: Buffer | Uint8Array;
    mimeType: string;
  }): Promise<void>;
  getObject(
    objectKey: string,
  ): Promise<{ body: Uint8Array; contentType: string; contentLength: number } | null>;
  headObject(objectKey: string): Promise<{ contentLength: number; contentType: string } | null>;
  copyObject(params: {
    sourceBucket: string;
    sourceKey: string;
    destinationKey: string;
  }): Promise<void>;
  // Batched delete; S3 reports missing keys as deleted, so re-running is idempotent.
  deleteObjects(objectKeys: string[]): Promise<{ deleted: string[]; failed: string[] }>;
  getBucket(): string;
}

export const STORAGE_SERVICE: unique symbol = Symbol("STORAGE_SERVICE");
