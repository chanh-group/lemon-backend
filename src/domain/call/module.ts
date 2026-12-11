import { DirectCallCleanupService } from "./direct-cleanup.js";
import { DirectCallCleanupPgRepository } from "./direct-cleanup.pg.js";
import { MediaAdmissionController, MediaAdmissionService } from "./admission.js";
import { DirectCallAccessPgRepository } from "./access.pg.js";
import { Global, Module } from "@nestjs/common";
import { RateLimitModule } from "../../middleware/ratelimit.module.js";
import { ConversationModule } from "../conversation/module.js";
import { CALL_DISCONNECT_HANDLER, GROUP_CALL_SOCKET_HANDLER } from "../realtime/constants.js";
import { GROUP_CALL_MEMBERSHIP_HANDLER } from "./constants.js";
import { GroupCallService } from "./group/service.js";
import { GroupCallPgRepository } from "./group/pg.js";
import { GROUP_CALL_REPOSITORY } from "./group/repository.js";
import { LiveKitMediaService } from "./media.js";
import { RealtimeModule } from "../realtime/module.js";
import { UserModule } from "../user/module.js";
import { CallController } from "./controller.js";
import { CallPgRepository } from "./pg.js";
import { CALL_REPOSITORY } from "./repository.js";
import { CallService } from "./service.js";

// Global: call state is app-wide. The realtime gateway resolves
// CALL_DISCONNECT_HANDLER lazily (ModuleRef, strict: false) rather than by
// constructor injection, which cannot see another module's exports at boot.
@Global()
@Module({
  imports: [RealtimeModule, ConversationModule, UserModule, RateLimitModule],
  controllers: [MediaAdmissionController, CallController],
  providers: [
    {
      provide: CALL_REPOSITORY,
      useClass: CallPgRepository,
    },
    CallService,
    DirectCallAccessPgRepository,
    DirectCallCleanupPgRepository,
    DirectCallCleanupService,
    MediaAdmissionService,
    CallPgRepository,
    GroupCallService,
    LiveKitMediaService,
    { provide: GROUP_CALL_REPOSITORY, useClass: GroupCallPgRepository },
    { provide: GROUP_CALL_SOCKET_HANDLER, useExisting: GroupCallService },
    { provide: GROUP_CALL_MEMBERSHIP_HANDLER, useExisting: GroupCallService },
    {
      provide: CALL_DISCONNECT_HANDLER,
      useExisting: CallService,
    },
  ],
  exports: [
    DirectCallCleanupService,
    CALL_REPOSITORY,
    CallService,
    CALL_DISCONNECT_HANDLER,
    GROUP_CALL_SOCKET_HANDLER,
    GROUP_CALL_MEMBERSHIP_HANDLER,
  ],
})
export class CallModule {}
