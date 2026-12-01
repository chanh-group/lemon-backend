import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  Optional,
} from "@nestjs/common";
import { STORAGE_SERVICE, type StorageService } from "../../utils/storage/store.js";
import { get_env } from "../../helpers/index.js";
import {
  MESSAGE_CLEANUP_BATCH_SIZE,
  MESSAGE_CLEANUP_CONCURRENCY,
  MESSAGE_CLEANUP_INTERVAL_MS,
} from "./constants.js";
import { MESSAGE_REPOSITORY, type MessageRepository } from "./repository.js";
import type { MessageCleanupJob } from "./schema.js";

@Injectable()
export class MessageCleanupService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MessageCleanupService.name);
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(
    @Inject(MESSAGE_REPOSITORY) private readonly repository: MessageRepository,
    @Optional() @Inject(STORAGE_SERVICE) private readonly storage?: StorageService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.storage || get_env("MESSAGE_CLEANUP_WORKER_ENABLED", "false") !== "true") return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), MESSAGE_CLEANUP_INTERVAL_MS);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async process(job: MessageCleanupJob): Promise<void> {
    try {
      if (!this.storage || job.bucket !== this.storage.getBucket()) {
        await this.repository.failCleanupJob(job.id, "BUCKET_MISMATCH");
        return;
      }
      if (await this.repository.hasLiveObjectReference(job.bucket, job.objectKey)) {
        await this.repository.deferCleanupJob(job.id);
        return;
      }
      const result = await this.storage.deleteObjects([job.objectKey]);
      if (result.failed.includes(job.objectKey) || (await this.storage.headObject(job.objectKey))) {
        await this.repository.failCleanupJob(job.id, "DELETE_NOT_CONFIRMED");
        return;
      }
      await this.repository.finishCleanupJob(job.id);
    } catch {
      this.logger.warn("Message object cleanup attempt failed", {
        reason: "STORAGE_OR_DATABASE_ERROR",
      });
      await this.repository.failCleanupJob(job.id, "STORAGE_ERROR");
    }
  }

  async tick(): Promise<void> {
    if (this.running || !this.storage) return;
    this.running = true;
    try {
      const jobs = await this.repository.claimCleanupJobs(MESSAGE_CLEANUP_BATCH_SIZE);
      for (let index = 0; index < jobs.length; index += MESSAGE_CLEANUP_CONCURRENCY) {
        await Promise.all(
          jobs.slice(index, index + MESSAGE_CLEANUP_CONCURRENCY).map((job) => this.process(job)),
        );
      }
      const health = await this.repository.cleanupJobHealth();
      if (health.exhausted > 0)
        this.logger.warn("Message object cleanup has exhausted jobs", { count: health.exhausted });
    } catch {
      this.logger.error("Message object cleanup tick failed", {
        reason: "STORAGE_OR_DATABASE_ERROR",
      });
    } finally {
      this.running = false;
    }
  }
}
