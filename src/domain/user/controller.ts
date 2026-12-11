import { RelationshipPgRepository } from "../friend/relationship.pg.js";
import { Body, Controller, Get, Param, Patch, Query } from "@nestjs/common";
import { CurrentUser } from "../../utils/decorators.js";
import type { AuthUser } from "../auth/types.js";
import { ok } from "../../utils/response.js";
import { parseCursorPage } from "../shared.js";
import { USER_SEARCH_MAX_LENGTH, USER_SEARCH_MIN_LENGTH } from "./constants.js";
import { toPublicUserResponse } from "./dto/mapper.js";
import { updateUserSchema, type UpdateUserDto } from "./dto/request.js";
import { UserService } from "./service.js";

@Controller("users")
export class UserController {
  constructor(
    private readonly userService: UserService,
    private readonly relationships: RelationshipPgRepository,
  ) {}

  @Patch("me")
  async updateProfile(
    @CurrentUser() currentUser: AuthUser,
    @Body({ schema: updateUserSchema }) body: UpdateUserDto,
  ) {
    const updated = await this.userService.updateProfile(currentUser.id, body);
    return ok(updated);
  }

  @Get("search")
  async search(
    @Query("q") query: string | undefined,
    @Query("field") field: string | undefined,
    @CurrentUser() currentUser: AuthUser,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
  ) {
    const page = parseCursorPage(cursor, limit, undefined, undefined, {
      allowOpaque: field === "username",
    });
    const value = query?.trim() ?? "";
    if (value.length < USER_SEARCH_MIN_LENGTH || value.length > USER_SEARCH_MAX_LENGTH) {
      return { items: [], hasMore: false };
    }
    const searchField = field === "email" ? "email" : field === "username" ? "username" : null;
    if (!searchField) {
      return { items: [], hasMore: false };
    }
    const users = await this.userService.search(
      value,
      searchField,
      currentUser.id,
      page.cursor,
      page.size,
    );
    return {
      ...users,
      items: await this.relationships.enrich(
        currentUser.id,
        users.items.map((user) => ({
          id: user.id,
          name: user.fullName,
          username: user.username,
          avatarUrl: user.avatarUrl ?? null,
        })),
        (row) => row.id,
      ),
    };
  }

  @Get("by-username/:username")
  async getByUsername(@Param("username") username: string, @CurrentUser() actor: AuthUser) {
    const cleanUsername = decodeURIComponent(username).trim().toLowerCase().replace(/^@/, "");
    const user = await this.userService.findByUsername(cleanUsername);
    return ok(
      user
        ? (
            await this.relationships.enrich(actor.id, [toPublicUserResponse(user)], (row) => row.id)
          )[0]!
        : null,
    );
  }

  @Get("by-email/:email")
  async getByEmail(@Param("email") email: string, @CurrentUser() actor: AuthUser) {
    const cleanEmail = decodeURIComponent(email).trim().toLowerCase();
    const user = await this.userService.findByEmail(cleanEmail);
    return ok(
      user
        ? (
            await this.relationships.enrich(actor.id, [toPublicUserResponse(user)], (row) => row.id)
          )[0]!
        : null,
    );
  }
}
