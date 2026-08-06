import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

import { type AllowedAiModel, isAllowedAiModel } from "./models.js";

const DEFAULT_AI_GATEWAY_ID = "default";
const METRICS_NAMESPACE = "governed-deployment";
const METRICS_SERVICE_NAME = "ai-gatekeeper";
const METRIC_UNIT_COUNT = "count";
const METRIC_UNIT_MILLISECONDS = "milliseconds";
const METRIC_UNIT_TOKENS = "tokens";
const MAX_METRIC_BLOB_LENGTH = 256;

type AiGatekeeperProps = {
  appId: string;
};

type AiQuotaUsage = {
  appId: string;
  tenantId: string;
  used: number;
  limit: number;
};

type QuotaReservation = { ok: true; usage: AiQuotaUsage } | { ok: false; usage: AiQuotaUsage };

type QuotaRow = {
  id: number;
  appId: string;
  tenantId: string;
  used: number;
  requestLimit: number;
};

/**
 * Per-app Durable Object that owns AI request quota state.
 *
 * One object instance is addressed by app id. It stores the provisioned request
 * limit and the current count so quota checks are strongly consistent before the
 * gatekeeper forwards a request to Workers AI.
 */
export class AiQuotaObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS quota (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          appId TEXT NOT NULL,
          tenantId TEXT NOT NULL,
          used INTEGER NOT NULL,
          requestLimit INTEGER NOT NULL
        )
      `);
    });
  }

  /** Initializes or updates the provisioned limit without resetting usage. */
  initQuota(appId: string, tenantId: string, limit: number): Promise<AiQuotaUsage> {
    assertNonEmptyString(appId, "appId");
    assertNonEmptyString(tenantId, "tenantId");
    assertPositiveInteger(limit, "limit");

    this.ctx.storage.sql.exec(
      `
        INSERT INTO quota (id, appId, tenantId, used, requestLimit)
        VALUES (1, ?, ?, 0, ?)
        ON CONFLICT(id) DO UPDATE SET
          appId = excluded.appId,
          tenantId = excluded.tenantId,
          requestLimit = excluded.requestLimit
      `,
      appId,
      tenantId,
      limit,
    );

    return Promise.resolve(this.readUsageOrThrow());
  }

  /** Reserves one request before model execution; future token quotas can increment by token count here. */
  reserveRequest(): Promise<QuotaReservation> {
    const usage = this.readUsageOrThrow();

    if (usage.used >= usage.limit) {
      return Promise.resolve({ ok: false, usage });
    }

    this.ctx.storage.sql.exec("UPDATE quota SET used = used + 1 WHERE id = 1");

    return Promise.resolve({ ok: true, usage: this.readUsageOrThrow() });
  }

  /** Reads current usage for dashboard quota aggregation. */
  getUsage(): Promise<AiQuotaUsage | undefined> {
    return Promise.resolve(this.readUsage());
  }

  /** Permanently clears this app's quota object; repeated cleanup remains safe. */
  async deleteQuota(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  private readUsageOrThrow(): AiQuotaUsage {
    const usage = this.readUsage();

    if (usage === undefined) {
      throw new Error("AI quota has not been initialized for app");
    }

    return usage;
  }

  private readUsage(): AiQuotaUsage | undefined {
    const row = this.ctx.storage.sql
      .exec<QuotaRow>("SELECT id, appId, tenantId, used, requestLimit FROM quota WHERE id = 1")
      .one();

    if (row === undefined) {
      return undefined;
    }

    return {
      appId: row.appId,
      tenantId: row.tenantId,
      used: row.used,
      limit: row.requestLimit,
    };
  }
}

/**
 * RPC service binding surface exposed to tenant Workers as env.AI.
 *
 * Tenant calls carry no explicit identity argument. The platform injects appId in
 * ctx.props on the service binding, which the Workers runtime authenticates as
 * deployer-controlled configuration.
 */
export class AiGatekeeperEntrypoint extends WorkerEntrypoint<Env, AiGatekeeperProps> {
  async run(model: string, input: unknown): Promise<unknown> {
    const appId = this.readAppIdFromProps();

    if (!isAllowedAiModel(model)) {
      emitAiMetric(this.env, {
        appId,
        tenantId: "unknown",
        model,
        metricName: "aiRequestsDenied",
        metricUnit: METRIC_UNIT_COUNT,
        value: 1,
        outcome: "model_not_allowed",
        errorCode: "model_not_allowed",
      });

      throw new AiGatekeeperError("model_not_allowed", `AI model is not allowed: ${model}`);
    }

    if (!isRecord(input)) {
      emitAiMetric(this.env, {
        appId,
        tenantId: "unknown",
        model,
        metricName: "aiRequestsDenied",
        metricUnit: METRIC_UNIT_COUNT,
        value: 1,
        outcome: "invalid_input",
        errorCode: "invalid_input",
      });

      throw new AiGatekeeperError("invalid_input", "AI input must be an object");
    }

    const quotaStub = this.env.AI_QUOTAS.getByName(appId);
    const reservation = await quotaStub.reserveRequest();

    if (!reservation.ok) {
      emitAiMetric(this.env, {
        appId,
        tenantId: reservation.usage.tenantId,
        model,
        metricName: "aiRequestsDenied",
        metricUnit: METRIC_UNIT_COUNT,
        value: 1,
        outcome: "quota_exceeded",
        errorCode: "quota_exceeded",
      });

      throw new AiGatekeeperError("quota_exceeded", "AI request quota exceeded", reservation.usage);
    }

    emitAiMetric(this.env, {
      appId,
      tenantId: reservation.usage.tenantId,
      model,
      metricName: "aiRequests",
      metricUnit: METRIC_UNIT_COUNT,
      value: 1,
      outcome: "allowed",
    });

    const startTime = performance.now();

    try {
      const output = await this.env.WORKERS_AI.run(model, input, {
        gateway: {
          id: readAiGatewayId(this.env),
          collectLog: true,
          metadata: {
            appId,
            tenantId: reservation.usage.tenantId,
          },
        },
      });
      const tokenUsage = extractTokenUsage(model, output);

      if (tokenUsage !== undefined) {
        emitTokenMetrics(this.env, appId, reservation.usage.tenantId, model, tokenUsage);
      }

      emitAiMetric(this.env, {
        appId,
        tenantId: reservation.usage.tenantId,
        model,
        metricName: "aiRequestLatency",
        metricUnit: METRIC_UNIT_MILLISECONDS,
        value: Math.max(0, performance.now() - startTime),
        outcome: "success",
      });

      return output;
    } catch (error) {
      emitAiMetric(this.env, {
        appId,
        tenantId: reservation.usage.tenantId,
        model,
        metricName: "aiErrors",
        metricUnit: METRIC_UNIT_COUNT,
        value: 1,
        outcome: "workers_ai_error",
        errorCode: error instanceof Error ? error.name : "unknown_error",
      });

      emitAiMetric(this.env, {
        appId,
        tenantId: reservation.usage.tenantId,
        model,
        metricName: "aiRequestLatency",
        metricUnit: METRIC_UNIT_MILLISECONDS,
        value: Math.max(0, performance.now() - startTime),
        outcome: "workers_ai_error",
        errorCode: error instanceof Error ? error.name : "unknown_error",
      });

      throw error;
    }
  }

  /** Writes the per-app quota state during capability provisioning. */
  initQuota(appId: string, tenantId: string, limit: number): Promise<AiQuotaUsage> {
    return this.env.AI_QUOTAS.getByName(appId).initQuota(appId, tenantId, limit);
  }

  /** Reads per-app usage for the control-plane tenant quota widget. */
  getUsage(appId: string): Promise<AiQuotaUsage | undefined> {
    assertNonEmptyString(appId, "appId");

    return this.env.AI_QUOTAS.getByName(appId).getUsage();
  }

  /** Deletes per-app quota state through the app-addressed Durable Object binding. */
  async deleteQuota(appId: string): Promise<void> {
    assertNonEmptyString(appId, "appId");

    await this.env.AI_QUOTAS.getByName(appId).deleteQuota();
  }

  private readAppIdFromProps(): string {
    const appId = this.ctx.props.appId;

    if (typeof appId !== "string" || appId.trim() === "") {
      throw new AiGatekeeperError(
        "missing_app_identity",
        "AI service binding is missing appId props",
      );
    }

    return appId;
  }
}

/** Minimal fetch handler for health/debug checks; tenant AI calls use RPC. */
export default {
  fetch(): Response {
    return Response.json({ ok: true, service: "gda-ai-gatekeeper" });
  },
} satisfies ExportedHandler<Env>;

class AiGatekeeperError extends Error {
  readonly code: string;
  readonly usage?: AiQuotaUsage;

  constructor(code: string, message: string, usage?: AiQuotaUsage) {
    super(message);
    this.name = "AiGatekeeperError";
    this.code = code;

    if (usage !== undefined) {
      this.usage = usage;
    }
  }
}

type AiMetricEvent = {
  appId: string;
  tenantId: string;
  model: string;
  metricName: string;
  metricUnit: string;
  value: number;
  outcome: string;
  errorCode?: string;
};

type AiTokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

// WAE schema for gda_app_router_metrics AI rows (positional — do not reorder):
// blob1 namespace, blob2 service, blob3 metric_name, blob4 metric_unit,
// blob5 app_id, blob6 tenant_id, blob7 model, blob8 outcome, blob9 error_code,
// double1 value, index1 app_id. The app id index lets future dashboard reads
// filter by repository-owned apps instead of trusting request-supplied tenant ids.
function emitAiMetric(env: Env, event: AiMetricEvent): void {
  try {
    env.APP_ROUTER_METRICS.writeDataPoint({
      blobs: [
        METRICS_NAMESPACE,
        METRICS_SERVICE_NAME,
        event.metricName,
        event.metricUnit,
        toMetricBlob(event.appId),
        toMetricBlob(event.tenantId),
        toMetricBlob(event.model),
        event.outcome,
        toMetricBlob(event.errorCode ?? ""),
      ],
      doubles: [event.value],
      indexes: [toMetricBlob(event.appId)],
    });
  } catch (error) {
    // Metrics are reporting-only; quota enforcement and AI forwarding must not
    // fail because the shared WAE dataset is unavailable or rejects a row.
    console.warn(
      JSON.stringify({
        message: "failed to emit AI usage metric",
        error: error instanceof Error ? error.message : String(error),
        appId: event.appId,
        metricName: event.metricName,
      }),
    );
  }
}

function emitTokenMetrics(
  env: Env,
  appId: string,
  tenantId: string,
  model: AllowedAiModel,
  tokenUsage: AiTokenUsage,
): void {
  for (const metric of [
    { metricName: "aiInputTokens", value: tokenUsage.inputTokens },
    { metricName: "aiOutputTokens", value: tokenUsage.outputTokens },
    { metricName: "aiTotalTokens", value: tokenUsage.totalTokens },
  ]) {
    emitAiMetric(env, {
      appId,
      tenantId,
      model,
      metricName: metric.metricName,
      metricUnit: METRIC_UNIT_TOKENS,
      value: metric.value,
      outcome: "success",
    });
  }
}

function extractTokenUsage(model: AllowedAiModel, output: unknown): AiTokenUsage | undefined {
  if (model === "@cf/meta/llama-3.1-8b-instruct-fast") {
    return extractLlama31FastTokenUsage(output);
  }

  // Adding a model to the allowlist requires documenting its Workers AI usage
  // shape here before token reporting can be trusted for billing or quota work.
  const exhaustiveModel: never = model;
  throw new Error(`unsupported token usage model: ${exhaustiveModel}`);
}

function extractLlama31FastTokenUsage(output: unknown): AiTokenUsage | undefined {
  if (!isRecord(output) || !isRecord(output.usage)) {
    return undefined;
  }

  // Workers AI responses have used both the OpenAI-compatible names and the
  // current input/output names. Keep reporting tolerant across deployments.
  const inputTokens =
    readNonNegativeNumber(output.usage.input_tokens) ??
    readNonNegativeNumber(output.usage.prompt_tokens);
  const reportedTotalTokens = readNonNegativeNumber(output.usage.total_tokens);
  const outputTokens =
    readNonNegativeNumber(output.usage.output_tokens) ??
    readNonNegativeNumber(output.usage.completion_tokens) ??
    (inputTokens !== undefined && reportedTotalTokens !== undefined
      ? Math.max(0, reportedTotalTokens - inputTokens)
      : undefined);
  const totalTokens =
    reportedTotalTokens ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined);

  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) {
    return undefined;
  }

  return { inputTokens, outputTokens, totalTokens };
}

function readNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toMetricBlob(value: string): string {
  return value.length <= MAX_METRIC_BLOB_LENGTH
    ? value
    : `${value.slice(0, MAX_METRIC_BLOB_LENGTH - 3)}...`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readAiGatewayId(env: Env): string {
  return env.AI_GATEWAY_ID.trim() === "" ? DEFAULT_AI_GATEWAY_ID : env.AI_GATEWAY_ID;
}

function assertNonEmptyString(value: string, name: string): void {
  if (value.trim() === "") {
    throw new Error(`${name} must be a non-empty string`);
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}
