import { Inject, Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { v7 as uuid } from "uuid";
import { CACHE_STORE, type CacheStore } from "../../utils/cache/store.js";
import { activeCallUserKey } from "../../utils/cache/keys.js";
import { SystemError } from "../../utils/errors/system.js";
import { CALL_CLEANUP_RETRY_MS } from "./constants.js";
import { DirectCallCleanupPgRepository } from "./direct-cleanup.pg.js";
import { LiveKitMediaService } from "./media.js";

@Injectable()
export class DirectCallCleanupService implements OnApplicationBootstrap {
  private readonly logger = new Logger(DirectCallCleanupService.name);
  private running = false;
  constructor(
    private readonly repo: DirectCallCleanupPgRepository,
    private readonly media: LiveKitMediaService,
    @Inject(CACHE_STORE) private readonly cache: CacheStore,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.drain();
  }

  @Interval(CALL_CLEANUP_RETRY_MS)
  async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const lease = uuid();
      const jobs = await this.repo.claim(lease);
      const results = await Promise.allSettled(
        jobs.map(async (job) => {
          if (job.callKind !== "DIRECT")
            throw new SystemError("database", "Invalid direct cleanup job");
          if (job.operation === "DELETE_ROOM") await this.media.deleteRoom(job.callId);
          else if (job.operation === "RELEASE_LOCK" && job.userId)
            await this.cache.releaseLock(activeCallUserKey(job.userId), job.callId);
          else throw new SystemError("database", "Unsupported direct cleanup operation");
        }),
      );
      await this.repo.settle(
        lease,
        jobs.filter((_, i) => results[i]!.status === "fulfilled").map((j) => j.id),
        jobs.filter((_, i) => results[i]!.status === "rejected").map((j) => j.id),
      );
      if (results.some((r) => r.status === "rejected"))
        this.logger.warn("Direct call cleanup pending retry");
    } catch (err) {
      this.logger.warn("Direct call cleanup failed", { err });
    } finally {
      this.running = false;
    }
  }
}
