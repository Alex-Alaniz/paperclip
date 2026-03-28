export type VoiceAlertOutcome =
  | "spoke"
  | "skipped_off_hours"
  | "skipped_policy"
  | "fallback_used"
  | "unavailable";

export interface VoiceAlertTelemetry {
  attempted: boolean;
  outcome: VoiceAlertOutcome;
  reason: string;
  fallbackUsed: boolean;
  deduped: boolean;
  emergency: boolean;
  businessHours: {
    timeZone: string;
    startHour: number;
    endHour: number;
    inWindow: boolean;
  };
}

export interface VoiceAlertFallbackResult {
  used: boolean;
  reason?: string;
}

export interface VoiceAlertParams {
  text: string;
  healthUrl: string;
  speakUrl: string;
  dedupeKey: string;
  emergency?: boolean;
  now?: Date;
  businessTimeZone?: string;
  businessHoursStart?: number;
  businessHoursEnd?: number;
  dedupeWindowMs?: number;
  fetchImpl?: typeof fetch;
  fallback?: (telemetry: VoiceAlertTelemetry) => Promise<VoiceAlertFallbackResult | void>;
}

export interface VoiceAlertResult {
  outcome: VoiceAlertOutcome;
  telemetry: VoiceAlertTelemetry;
}

const DEFAULT_TIME_ZONE = "America/New_York";
const DEFAULT_START_HOUR = 9;
const DEFAULT_END_HOUR = 20;
const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const dedupeState = new Map<string, { text: string; atMs: number }>();

function getHourInTimeZone(date: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    hour12: false,
    timeZone,
  });
  const parts = formatter.formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  return Number.isFinite(hour) ? hour : 0;
}

function inBusinessHours(date: Date, timeZone: string, startHour: number, endHour: number): boolean {
  const hour = getHourInTimeZone(date, timeZone);
  return hour >= startHour && hour < endHour;
}

function buildTelemetry(params: {
  outcome: VoiceAlertOutcome;
  reason: string;
  attempted: boolean;
  fallbackUsed: boolean;
  deduped: boolean;
  emergency: boolean;
  inWindow: boolean;
  timeZone: string;
  startHour: number;
  endHour: number;
}): VoiceAlertTelemetry {
  return {
    attempted: params.attempted,
    outcome: params.outcome,
    reason: params.reason,
    fallbackUsed: params.fallbackUsed,
    deduped: params.deduped,
    emergency: params.emergency,
    businessHours: {
      timeZone: params.timeZone,
      startHour: params.startHour,
      endHour: params.endHour,
      inWindow: params.inWindow,
    },
  };
}

async function runFallback(
  fallback: VoiceAlertParams["fallback"],
  telemetry: VoiceAlertTelemetry,
): Promise<VoiceAlertFallbackResult> {
  if (!fallback) return { used: false };
  const result = await fallback(telemetry);
  return result ?? { used: false };
}

export function resetVoiceAlertDedupeState(): void {
  dedupeState.clear();
}

export async function attemptVoiceAlert(params: VoiceAlertParams): Promise<VoiceAlertResult> {
  const now = params.now ?? new Date();
  const emergency = params.emergency === true;
  const timeZone = params.businessTimeZone ?? DEFAULT_TIME_ZONE;
  const startHour = params.businessHoursStart ?? DEFAULT_START_HOUR;
  const endHour = params.businessHoursEnd ?? DEFAULT_END_HOUR;
  const dedupeWindowMs = params.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
  const fetchImpl = params.fetchImpl ?? fetch;
  const inWindow = inBusinessHours(now, timeZone, startHour, endHour);
  const dedupeKey = `${params.dedupeKey}::${params.text.trim()}`;
  const existing = dedupeState.get(dedupeKey);

  if (existing && now.getTime() - existing.atMs < dedupeWindowMs) {
    const telemetry = buildTelemetry({
      outcome: "skipped_policy",
      reason: "deduped_recent_alert",
      attempted: false,
      fallbackUsed: false,
      deduped: true,
      emergency,
      inWindow,
      timeZone,
      startHour,
      endHour,
    });
    return { outcome: telemetry.outcome, telemetry };
  }

  if (!inWindow && !emergency) {
    const telemetry = buildTelemetry({
      outcome: "skipped_off_hours",
      reason: "outside_business_hours",
      attempted: false,
      fallbackUsed: false,
      deduped: false,
      emergency,
      inWindow,
      timeZone,
      startHour,
      endHour,
    });
    return { outcome: telemetry.outcome, telemetry };
  }

  let healthOk = false;
  try {
    const response = await fetchImpl(params.healthUrl, { method: "GET" });
    if (response.ok) {
      const payload = await response.json().catch(() => null);
      healthOk = payload !== null && typeof payload === "object" && (payload as { status?: string }).status === "ok";
    }
  } catch {
    healthOk = false;
  }

  if (!healthOk) {
    const baseTelemetry = buildTelemetry({
      outcome: "unavailable",
      reason: "voxclaw_health_unavailable",
      attempted: true,
      fallbackUsed: false,
      deduped: false,
      emergency,
      inWindow,
      timeZone,
      startHour,
      endHour,
    });
    const fallbackResult = await runFallback(params.fallback, baseTelemetry);
    const telemetry = {
      ...baseTelemetry,
      outcome: fallbackResult.used ? "fallback_used" : "unavailable",
      fallbackUsed: fallbackResult.used,
      reason: fallbackResult.used ? (fallbackResult.reason ?? "voxclaw_unavailable_fallback_used") : baseTelemetry.reason,
    } satisfies VoiceAlertTelemetry;
    return { outcome: telemetry.outcome, telemetry };
  }

  try {
    const response = await fetchImpl(params.speakUrl, {
      method: "POST",
      headers: {
        "content-type": "text/plain; charset=utf-8",
      },
      body: params.text,
    });
    if (response.ok) {
      dedupeState.set(dedupeKey, { text: params.text, atMs: now.getTime() });
      const telemetry = buildTelemetry({
        outcome: "spoke",
        reason: emergency ? "emergency_voice_alert_sent" : "voice_alert_sent",
        attempted: true,
        fallbackUsed: false,
        deduped: false,
        emergency,
        inWindow,
        timeZone,
        startHour,
        endHour,
      });
      return { outcome: telemetry.outcome, telemetry };
    }
  } catch {
    // fall through to fallback handling below
  }

  const baseTelemetry = buildTelemetry({
    outcome: "unavailable",
    reason: "voxclaw_speak_failed",
    attempted: true,
    fallbackUsed: false,
    deduped: false,
    emergency,
    inWindow,
    timeZone,
    startHour,
    endHour,
  });
  const fallbackResult = await runFallback(params.fallback, baseTelemetry);
  const telemetry = {
    ...baseTelemetry,
    outcome: fallbackResult.used ? "fallback_used" : "unavailable",
    fallbackUsed: fallbackResult.used,
    reason: fallbackResult.used ? (fallbackResult.reason ?? "voxclaw_speak_failed_fallback_used") : baseTelemetry.reason,
  } satisfies VoiceAlertTelemetry;
  return { outcome: telemetry.outcome, telemetry };
}
