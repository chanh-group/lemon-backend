import { Global, Module } from "@nestjs/common";
import { RateLimitModule } from "../../middleware/ratelimit.module.js";
import { RealtimeModule } from "../realtime/module.js";
import { UserModule } from "../user/module.js";
import { FriendController } from "./controller.js";
import { USER_PROFILE_CACHE_INVALIDATOR } from "../user/repository.js";
import { FRIEND_REPOSITORY } from "./repository.js";
import { FriendPgRepository } from "./pg.js";
import { ProfileFeedCacheInvalidator } from "./profile-feed-cache.service.js";
import { FriendService } from "./service.js";

import { RelationshipPgRepository } from "./relationship.pg.js";
import { RelationshipService } from "./relationship.service.js";
import { RelationshipController } from "./relationship.controller.js";

@Global()
@Module({
  imports: [UserModule, RealtimeModule, RateLimitModule],
  controllers: [FriendController, RelationshipController],
  providers: [
    {
      provide: FRIEND_REPOSITORY,
      useClass: FriendPgRepository,
    },
    FriendService,
    RelationshipPgRepository,
    RelationshipService,
    ProfileFeedCacheInvalidator,
    { provide: USER_PROFILE_CACHE_INVALIDATOR, useExisting: ProfileFeedCacheInvalidator },
  ],
  exports: [
    FriendService,
    RelationshipPgRepository,
    RelationshipService,
    USER_PROFILE_CACHE_INVALIDATOR,
  ],
})
export class FriendModule {}
