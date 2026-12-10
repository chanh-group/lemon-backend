# LemonChat Backend (`LemonCore`)

Backend cho app chat LemonChat — NestJS + Drizzle ORM + PostgreSQL + Redis. Code chạy được cả trên **Node ≥ 20** và Bun (cấm dùng API native của Bun như `bun:*` để bạn nào dùng Node vẫn chạy được).

## Stack

| Thành phần    | Công nghệ                       |
| ------------- | ------------------------------- |
| Framework     | NestJS 12 + Express             |
| ORM / DB      | Drizzle ORM + PostgreSQL 16     |
| Cache         | Redis qua `ioredis`             |
| Test          | Vitest (unit) + Supertest (e2e) |
| Lint / Format | oxlint (type-aware) + oxfmt     |
| Package mgr   | Bun (`bun.lock`)                |

## Chạy local

Yêu cầu: Node ≥ 20 (hoặc Bun), PostgreSQL 16, Redis đang chạy ở local.

```bash
cp .env.example .env   # rồi sửa lại cho khớp máy bạn
bun install

# migrate DB
bun run db:migrate

# chạy dev (watch mode)
bun run start:dev
```

> **Lưu ý migration `0001` (unique `notes.user_id`):** nếu DB đã có dữ liệu `notes` từ trước
> (có thể tồn tại nhiều note/1 user do race đã fix), kiểm tra trước:
> `SELECT user_id, count(*) FROM notes GROUP BY user_id HAVING count(*) > 1;`
> Nếu có kết quả, chạy dedupe (giữ note mới nhất mỗi user) **trước khi** `db:migrate`:
>
> ```sql
> DELETE FROM notes n USING notes o
> WHERE n.user_id = o.user_id
>   AND (n.created_at < o.created_at OR (n.created_at = o.created_at AND n.id < o.id));
> ```
>
> **Lưu ý migration `0002` (CHECK constraints cho `stories`/`notes`):** các rule mới
> (caption ≤ 500 ký tự, `width`/`height`/`duration_ms` ≥ 0, background ≤ 200 ký tự)
> chưa được code cũ enforce, nên row cũ có thể vi phạm. Kiểm tra trước:
> `SELECT id FROM stories WHERE char_length(caption) > 500 OR width < 0 OR height < 0 OR duration_ms < 0;`
> và `SELECT id FROM notes WHERE char_length(background) > 200;`
> Nếu có kết quả, dọn các row vi phạm (sửa hoặc xóa) **trước khi** `db:migrate`.
>
> Không sửa file SQL sinh tự động trong `drizzle/`.

App mặc định nghe ở `http://localhost:3000` (đổi qua `PORT`).
Readiness endpoint `GET /api/health/ready` trả `200` khi Redis sẵn sàng và `503` khi Redis lỗi; các HTTP request khác cũng trả `503` trong lúc instance chưa sẵn sàng.

| Lệnh                                               | Để làm gì                              |
| -------------------------------------------------- | -------------------------------------- |
| `bun run start:dev`                                | Chạy dev, tự reload                    |
| `bun run build` + `bun run start:prod`             | Build rồi chạy production              |
| `bun run typecheck`                                | `tsc --noEmit` — phải xanh             |
| `bun run lint`                                     | oxlint type-aware — phải sạch          |
| `bun run fmt`                                      | Format toàn repo (oxfmt)               |
| `bun run test`                                     | Unit tests (`test/unit/**`)            |
| `bun run test:e2e`                                 | E2E tests (`test/e2e/**`, cần DB thật) |
| `bun run test:cov`                                 | Unit tests + coverage                  |
| `bun run db:generate` / `db:migrate` / `db:studio` | Drizzle Kit                            |

## Biến môi trường

Xem đầy đủ ở `.env.example`. Các biến quan trọng:

| Biến                          | Ví dụ / Ghi chú                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `DATABASE_URL`                | `postgres://postgres:postgres@localhost:5432/lemon_chat`                             |
| `REDIS_URL`                   | `redis://localhost:6379`                                                             |
| `JWT_SECRET`                  | Chuỗi bí mật **≥ 32 bytes**                                                          |
| `JWT_ISSUER` / `JWT_AUDIENCE` | `lemon-chat` / `lemon-chat-client`                                                   |
| `NODE_ENV`                    | `development` / `production` (quyết định format log)                                 |
| `FRONTEND_URL`                | URL FE, dùng cho CORS                                                                |
| `TRUST_PROXY`                 | Mặc định `loopback`; đặt dải IP của proxy tin cậy khi chạy sau ingress/load balancer |
| `METRICS_TOKEN`               | Token Bearer tùy chọn; để trống thì `/metrics` bị tắt                                |

Đọc env trong code luôn qua helper `get_env()` (`src/helpers/index.ts`) — thiếu biến bắt buộc là crash ngay lúc boot, không fail âm thầm.

### Docker Compose production

Sao chép `.env.example` thành `.env` và cấu hình các secret, S3, SMTP và URL cho môi trường production. Ngoài các biến ứng dụng, `docker-compose.prod.yml` yêu cầu `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `NODE_IP` và `LIVEKIT_PUBLIC_URL` không rỗng. Dùng thông tin PostgreSQL an toàn cho URL vì Compose ghép trực tiếp chúng vào `DATABASE_URL`. Thay LiveKit key/secret mẫu bằng thông tin riêng đủ mạnh (secret ít nhất 32 bytes).

`NODE_IP` là địa chỉ IP công khai của máy LiveKit; `LIVEKIT_PUBLIC_URL` là URL WebSocket công khai (`wss://...`) mà client truy cập qua proxy TLS. Hai biến này chỉ cần cho production Compose; không đặt `LIVEKIT_PUBLIC_URL` trong môi trường local nếu muốn giữ fallback hiện tại. API và LiveKit dùng chung key/secret trong `.env`.

Kiểm tra cấu hình rồi triển khai (không chia sẻ output của `config` vì có thể chứa secret):

```bash
docker compose -f docker-compose.prod.yml config --quiet
docker compose -f docker-compose.prod.yml up -d --build
```

## Storage (S3)

Media (story/note) upload trực tiếp lên S3-compatible storage bằng presigned URL. Cấu hình qua env (để trống ở dev cũng boot được — presign/verify sẽ fail closed 503):

| Biến                   | Ví dụ / Ghi chú                                                                |
| ---------------------- | ------------------------------------------------------------------------------ |
| `S3_BUCKET`            | `lemon-stories` (dev mặc định `lemon-stories`; production bắt buộc)            |
| `S3_REGION`            | `us-east-1`; với Cloudflare R2 dùng `auto`                                     |
| `S3_ENDPOINT`          | Bỏ trống nếu dùng AWS S3 gốc; R2: `https://<account>.r2.cloudflarestorage.com` |
| `S3_FORCE_PATH_STYLE`  | `true` khi dùng MinIO, `false` với R2/AWS S3                                   |
| `S3_ACCESS_KEY_ID`     | Bắt buộc ở production                                                          |
| `S3_SECRET_ACCESS_KEY` | Bắt buộc ở production                                                          |
| `S3_PRESIGN_TTL_SECS`  | `300` (5 phút)                                                                 |

- **Cloudflare R2**: `S3_REGION=auto` + `S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com` (giữ `S3_FORCE_PATH_STYLE=false`).
- **MinIO (local)**: `S3_ENDPOINT=http://localhost:9000` + `S3_FORCE_PATH_STYLE=true`.
- Production (nhận biết khi `APP_ENV` **hoặc** `NODE_ENV` = `production`) thiếu `S3_BUCKET`/`S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` → **crash ngay lúc boot** (fail fast). Dev/test thiếu config → `UnavailableStorageService`, mọi thao tác fail closed (503).

> **Known limitation (D9):** object đã upload lên prefix `stories/` nhưng verify thất bại (sai MIME/kích thước, chưa gắn story) hiện **không được dọn** trong batch này. Khuyến nghị đặt S3 lifecycle rule tự xoá object prefix `stories/` chưa gắn story sau N ngày (Batch C/D sẽ xử lý).

## Cấu trúc thư mục

```
src/
  main.ts                 # bootstrap (logger, PORT)
  app.ts                  # root module
  configs/                # module Global: database.ts, cache.ts, schema.ts (barrel)
  domain/<name>/          # theo domain: controller.ts, service.ts, module.ts,
                          # repository.ts (interface), pg.ts (Drizzle impl),
                          # schema.ts, dto/{request,response,mapper}.ts
  middleware/             # request-logger.ts (access log 1 dòng/request)
  utils/cache/            # CacheStore interface + Redis/Memory backend (Lua atomic)
  utils/                  # logger.ts (AppLogger), database.ts, i18n/
  helpers/                # get_env(), ...
test/unit/...             # mirror theo src (VD: src/utils/cache/keys.ts
test/e2e/...              #   -> test/unit/utils/cache/keys.spec.ts)
drizzle/                  # migration SQL đã generate (sql-first)
```

**Quy ước đặt tên file** (học từ Rust): file chỉ mang tên **role**, không lặp tên folder — `service.ts` chứ không phải `example.service.ts`, `pg.ts` chứ không phải `user.pg.ts`, `store.ts` chứ không phải `cache-store.interface.ts`. Tên class/interface giữ nguyên (`ExampleService`, `CacheModule`...). Import ESM bắt buộc kèm suffix `.js` (`from "./service.js"`).

Chi tiết quy ước cho người/agent sửa code: xem `AGENTS.md`.

## Logging Convention

Dự án sử dụng NestJS `Logger` chuẩn (`@nestjs/common`) với cấu hình tập trung tại `src/utils/logger.ts`. Mọi service khởi tạo logger độc lập theo tên class:

```typescript
import { Injectable, Logger } from "@nestjs/common";

@Injectable()
export class ExampleService {
  private readonly logger = new Logger(ExampleService.name);

  someMethod() {
    // Thứ tự tham số chuẩn Nest: message trước, metadata/object sau (ngược với Pino)
    this.logger.log("User signed up successfully", { userId: "123" });
  }
}
```

`RequestLoggerMiddleware` tự động ghi 1 dòng mỗi request (`method, path` đã strip query, `status, durationMs`), phân level theo status (`<400` log, `4xx` warn, `5xx` error).

### Quy ước log level:

- `log`: Business event thành công (ví dụ: `User signed up`, `Conversation created`).
- `warn`: Attempt thất bại nhưng nằm trong dự tính nghiệp vụ (ví dụ: `Invalid invite code`, `Password mismatch`).
- `error`: Exception / lỗi hệ thống không mong muốn (kèm `{ err }`).
- `debug`: Chi tiết query / kỹ thuật hỗ trợ dev (chỉ bật ở development).
- `verbose`: Trace chi tiết hơn `debug` (chỉ bật ở development).
- `fatal`: Lỗi làm process không thể tiếp tục.

### Định dạng output:

- **Development** (`NODE_ENV` khác `production`): human-readable, có màu, timestamp ISO 8601.
- **Production** (`NODE_ENV=production`): 1 dòng JSON mỗi log, timestamp ISO 8601, tắt `debug`/`verbose`.

```json
{
  "level": "log",
  "pid": 123,
  "timestamp": "2026-10-13T03:00:00.000Z",
  "message": "User signed up successfully",
  "params": { "userId": "123" }
}
```

### Định dạng & Quy tắc:

1. **Message**: Dùng string literal ổn định, ngắn gọn để dễ grep log (không nối chuỗi động vào message).
2. **Metadata**: Dùng plain object truyền ở tham số thứ 2.
3. **Thứ tự tham số**: `logger.log(message, context/meta)` — **Message trước, Object sau** (chú ý ngược với `(obj, msg)` của Pino).

## Đóng góp

- Mỗi việc một nhánh (`feat/...`, `fix/...`, `refactor/...`), commit theo conventional commits (`feat(cache): ...`).
- Mở PR vào `main` trên GitHub UI, chờ review rồi merge. Không push thẳng `main`.
- Trước khi báo xong việc: `bun run typecheck && bun run lint && bun run test` phải xanh hết.

## Story: cập nhật và truy cập media

- `GET /api/stories/:id/reactions` (Bearer token): chỉ chủ story còn hiệu lực xem được danh sách phân trang `items`, `nextCursor`, `hasMore`. Phản hồi bổ sung `totalCount` và `summary` (mảng `{ emoji, count }`), thống kê trên toàn bộ kết quả, không chỉ trang hiện tại. Nếu có bộ lọc `kind=LIKE` hoặc `kind=REACTION`, thống kê cũng áp dụng bộ lọc đó.
- `PATCH /api/stories/:id` (Bearer token): chủ sở hữu có thể cập nhật story còn hiệu lực bằng các trường tùy chọn `caption` (tối đa 500 ký tự), `background` (tối đa 200 ký tự), `allowReplies`, `allowReactions`. Phải gửi ít nhất một trường. API trả về story đã cập nhật; không thay đổi thời điểm hết hạn hoặc tệp media. Story văn bản phải còn nội dung hoặc nền. Story đã xóa/hết hạn không sửa được.
- `GET /api/stories/:id/media` (Bearer token): trả `{ success: true, data: { url } }`, là URL ký tạm thời để xem media. Người xem phải có quyền xem story đang hoạt động; media story đã lưu trữ chỉ chủ sở hữu xem được. Không lưu URL này như URL cố định; gọi lại khi URL hết hạn. Story văn bản hoặc story không tồn tại trả lỗi.
- Media mới: gọi `POST /api/files/presign`, PUT file lên URL được cấp, sau đó `POST /api/stories` với `objectKey`. Có thể dùng `POST /api/files/upload` làm phương án thay thế nếu PUT trực tiếp thất bại. Ảnh tối đa 10 MiB, video tối đa 50 MiB.

Kiểm thử luồng story: `bun run test:e2e -- test/e2e/story-flow.e2e-spec.ts` cần PostgreSQL đã migrate, Redis và JWT secret của môi trường **test**. Test tạo người dùng và quan hệ bạn bè tạm, gọi HTTP với JWT thật, rồi dọn người dùng sau khi chạy. Storage trong test được thay bằng server HTTP in-memory, do đó test này không xác nhận chữ ký S3 hoặc cấu hình CORS của R2/MinIO thật.
