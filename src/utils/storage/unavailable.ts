import { StorageError } from "./error.js";
import type { PresignGetParams, StorageService } from "./store.js";

// Dev/test without S3 configuration: boot stays safe; every call fails closed.
export class UnavailableStorageService implements StorageService {
  async presignPut(_params: {
    objectKey: string;
    mimeType: string;
    contentLength?: number;
  }): Promise<{ uploadUrl: string }> {
    throw new StorageError("storage is not configured");
  }

  async presignGet(_params: PresignGetParams): Promise<{ downloadUrl: string }> {
    throw new StorageError("storage is not configured");
  }

  async putObject(_params: {
    objectKey: string;
    body: Buffer | Uint8Array;
    mimeType: string;
  }): Promise<void> {
    throw new StorageError("storage is not configured");
  }

  async getObject(
    _objectKey: string,
  ): Promise<{ body: Uint8Array; contentType: string; contentLength: number } | null> {
    throw new StorageError("storage is not configured");
  }

  async headObject(
    _objectKey: string,
  ): Promise<{ contentLength: number; contentType: string } | null> {
    throw new StorageError("storage is not configured");
  }

  async copyObject(_params: {
    sourceBucket: string;
    sourceKey: string;
    destinationKey: string;
  }): Promise<void> {
    throw new StorageError("Storage unavailable");
  }

  async deleteObjects(_objectKeys: string[]): Promise<{ deleted: string[]; failed: string[] }> {
    throw new StorageError("storage is not configured");
  }

  getBucket(): string {
    throw new StorageError("storage is not configured");
  }
}
