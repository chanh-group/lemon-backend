import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/module.js";
import { ChatGateway } from "./gateway.js";
import { RealtimeService } from "./service.js";
import { ConversationPgRepository } from "../conversation/pg.js";
import { RateLimitModule } from "../../middleware/ratelimit.module.js";

@Module({
  imports: [AuthModule, RateLimitModule],
  providers: [ChatGateway, RealtimeService, ConversationPgRepository],
  exports: [RealtimeService, ChatGateway],
})
export class RealtimeModule {}
