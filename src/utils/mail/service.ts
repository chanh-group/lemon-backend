import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import nodemailer, { type Transporter } from "nodemailer";
import PQueue from "p-queue";
import {
  MAIL_QUEUE_CONCURRENCY,
  MAIL_QUEUE_MAX_SIZE,
  MAIL_QUEUE_DRAIN_TIMEOUT_MS,
  MAIL_RETRY_BACKOFFS_MS,
  MAIL_RETRY_COUNT,
  RESEND_SEND_TIMEOUT_MS,
  RESEND_SEND_URL,
} from "./constants.js";
import {
  buildTransportOptions,
  from_env,
  isEnabled,
  MAIL_CONFIG,
  validate,
  type MailConfig,
} from "./config.js";
import { renderOtpEmail } from "./templates.js";
import type { MailJob, SendOtpMailOptions } from "./types.js";

class MailProviderError extends Error {
  constructor(readonly status: number) {
    super("Email provider rejected request");
    this.name = "MailProviderError";
  }
}

@Injectable()
export class MailService implements OnModuleDestroy {
  private readonly logger = new Logger(MailService.name);
  private readonly queue: PQueue;
  private readonly transporter: Transporter | null;
  private readonly fromAddress: string;
  private readonly provider: string;
  private readonly resendApiKey: string;

  constructor(@Inject(MAIL_CONFIG) config: MailConfig = from_env()) {
    this.queue = new PQueue({ concurrency: MAIL_QUEUE_CONCURRENCY });

    validate(config);
    this.fromAddress = config.from;
    this.provider = config.provider ?? "smtp";
    this.resendApiKey = config.resendApiKey ?? "";

    if (this.provider === "resend") {
      this.transporter = null;
      this.logger.log("Resend email transport initialized", {
        action: "mail.init",
        provider: "resend",
      });
      return;
    }

    if (!isEnabled(config)) {
      this.transporter = null;
      this.logger.warn("SMTP not configured. Emails will be logged to console (log-only mode)", {
        action: "mail.log_only_mode",
      });
      return;
    }

    const options = buildTransportOptions(config);
    if (options.plaintextRelay) {
      this.logger.warn(`Non-standard SMTP port ${config.port}; using plaintext (dev relay only)`, {
        action: "mail.plaintext_relay",
        host: config.host,
        port: config.port,
      });
    }
    this.transporter = nodemailer.createTransport({
      host: options.host,
      port: options.port,
      secure: options.secure,
      requireTLS: options.requireTLS,
      auth: options.auth,
      connectionTimeout: options.connectionTimeout,
    });
    this.logger.log("SMTP transporter initialized", {
      action: "mail.init",
      host: options.host,
      port: options.port,
    });
  }

  async sendOtp(options: SendOtpMailOptions): Promise<void> {
    const { subject, text, html } = renderOtpEmail(options.code, options.purpose, options.lang);

    const job: MailJob = {
      to: options.to,
      subject,
      text,
      html,
    };

    try {
      await this.deliverDirect(job, crypto.randomUUID());
      if (this.provider !== "smtp" || this.transporter) {
        this.logger.log("OTP email accepted", { action: "mail.otp_accepted" });
      }
    } catch (err: unknown) {
      if (err instanceof MailProviderError) {
        this.logger.error("OTP email rejected", {
          action: "mail.otp_rejected",
          status: err.status,
        });
        // Both auth endpoints hide account existence. A transport error only
        // for eligible addresses would turn them into account lookup oracles.
        return;
      }
      if (
        err instanceof TypeError ||
        (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"))
      ) {
        // A timeout/network failure is ambiguous: the provider might have
        // accepted the email. Keep the OTP usable for manual resend.
        this.logger.warn("OTP email outcome unknown", { action: "mail.otp_uncertain" });
        return;
      }
      this.logger.error("OTP email failed unexpectedly", { action: "mail.otp_failed" });
    }
  }

  async sendRaw(job: MailJob): Promise<void> {
    if (this.queue.size >= MAIL_QUEUE_MAX_SIZE) {
      this.logger.warn("Mail queue is full, dropping raw email", {
        action: "mail.queue_full",
      });
      return;
    }

    const idempotencyKey = crypto.randomUUID();
    void this.queue.add(() => this.deliverOnce(job, 0, idempotencyKey));
  }

  getQueueSize(): number {
    return this.queue.size;
  }

  async onModuleDestroy(): Promise<void> {
    try {
      this.logger.log("Draining mail queue on shutdown...", { action: "mail.drain" });
      await Promise.race([
        this.queue.onIdle(),
        new Promise((resolve) => setTimeout(resolve, MAIL_QUEUE_DRAIN_TIMEOUT_MS)),
      ]);
      if (this.transporter) {
        this.transporter.close();
      }
    } catch (err: unknown) {
      this.logger.warn(`Error while draining mail queue: ${String(err)}`);
    }
  }

  /** One delivery attempt; retryable failures re-enqueue instead of sleeping here. */
  private async deliverOnce(job: MailJob, attempt: number, idempotencyKey: string): Promise<void> {
    try {
      await this.deliverDirect(job, idempotencyKey);

      this.logger.log("Mail sent successfully", {
        action: "mail.sent",
        attempt: attempt + 1,
      });
    } catch {
      this.retryOrFail(job, attempt, idempotencyKey);
    }
  }

  private async deliverDirect(job: MailJob, idempotencyKey: string): Promise<void> {
    if (this.provider === "resend") {
      const response = await fetch(RESEND_SEND_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.resendApiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          from: this.fromAddress,
          to: [job.to],
          subject: job.subject,
          text: job.text,
          html: job.html,
        }),
        signal: AbortSignal.timeout(RESEND_SEND_TIMEOUT_MS),
      });
      if (!response.ok) throw new MailProviderError(response.status);
      return;
    }
    if (this.transporter) {
      await this.transporter.sendMail({
        from: this.fromAddress,
        to: job.to,
        subject: job.subject,
        text: job.text,
        html: job.html,
      });
      return;
    }
    this.logger.log("Email delivered (log-only mode)", { action: "mail.send_dev" });
  }

  /**
   * Re-enqueue the send after its backoff delay (p-queue has no per-task
   * `delay`, so the wait happens outside the queue) — the worker slot stays
   * free for other mail while this one backs off. Exhausted retries are dropped.
   */
  private retryOrFail(job: MailJob, attempt: number, idempotencyKey: string): void {
    const attemptsMade = attempt + 1;
    this.logger.warn("Mail delivery failed", {
      action: "mail.delivery_failed",
      attempt: attemptsMade,
    });

    if (attemptsMade > MAIL_RETRY_COUNT) {
      this.logger.warn("Mail permanently failed after all retries", {
        action: "mail.send_failed",
      });
      return;
    }

    const delay = MAIL_RETRY_BACKOFFS_MS[attemptsMade - 1] ?? MAIL_RETRY_BACKOFFS_MS.at(-1)!;
    setTimeout(() => {
      void this.queue.add(() => this.deliverOnce(job, attemptsMade, idempotencyKey));
    }, delay);
  }
}
