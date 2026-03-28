import { describe, expect, it, afterEach, vi } from "vitest";
import { attemptVoiceAlert, resetVoiceAlertDedupeState } from "../services/voice-alerts.js";

describe("voice alerts", () => {
  afterEach(() => {
    resetVoiceAlertDedupeState();
    vi.restoreAllMocks();
  });

  it("speaks during business hours when VoxClaw is healthy", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "ok" }), { status: 200 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const result = await attemptVoiceAlert({
      text: "CEO needs you in the war room.",
      healthUrl: "http://alexs-mac-mini-3.local:4140/status",
      speakUrl: "http://alexs-mac-mini-3.local:4140/read",
      dedupeKey: "issue:BEA-192",
      now: new Date("2026-03-28T14:00:00.000Z"),
      fetchImpl,
    });

    expect(result.outcome).toBe("spoke");
    expect(result.telemetry.attempted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenNthCalledWith(2, "http://alexs-mac-mini-3.local:4140/read", {
      method: "POST",
      headers: {
        "content-type": "text/plain; charset=utf-8",
      },
      body: "CEO needs you in the war room.",
    });
  });

  it("skips non-emergency alerts outside business hours", async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const result = await attemptVoiceAlert({
      text: "Routine status update.",
      healthUrl: "http://alexs-mac-mini-3.local:4140/status",
      speakUrl: "http://alexs-mac-mini-3.local:4140/read",
      dedupeKey: "issue:BEA-192",
      now: new Date("2026-03-28T11:00:00.000Z"),
      fetchImpl,
    });

    expect(result.outcome).toBe("skipped_off_hours");
    expect(result.telemetry.reason).toBe("outside_business_hours");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("allows emergency alerts outside business hours and falls back if speech fails", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "ok" }), { status: 200 }))
      .mockResolvedValueOnce(new Response("nope", { status: 503 }));
    const fallback = vi.fn().mockResolvedValue({ used: true, reason: "paperclip_comment_and_alert_channel" });

    const result = await attemptVoiceAlert({
      text: "Critical incident on production.",
      healthUrl: "http://alexs-mac-mini-3.local:4140/status",
      speakUrl: "http://alexs-mac-mini-3.local:4140/read",
      dedupeKey: "incident:prod-1",
      emergency: true,
      now: new Date("2026-03-28T11:00:00.000Z"),
      fetchImpl,
      fallback,
    });

    expect(result.outcome).toBe("fallback_used");
    expect(result.telemetry.fallbackUsed).toBe(true);
    expect(result.telemetry.emergency).toBe(true);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("uses fallback when VoxClaw is unavailable during business hours", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const fallback = vi.fn().mockResolvedValue({ used: true, reason: "paperclip_comment_and_alert_channel" });

    const result = await attemptVoiceAlert({
      text: "Heads up: monitor the deploy.",
      healthUrl: "http://alexs-mac-mini-3.local:4140/status",
      speakUrl: "http://alexs-mac-mini-3.local:4140/read",
      dedupeKey: "issue:BEA-192",
      now: new Date("2026-03-28T15:00:00.000Z"),
      fetchImpl,
      fallback,
    });

    expect(result.outcome).toBe("fallback_used");
    expect(result.telemetry.reason).toBe("paperclip_comment_and_alert_channel");
    expect(result.telemetry.attempted).toBe(true);
  });

  it("dedupes repeated identical alerts on the same issue", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "ok" }), { status: 200 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const first = await attemptVoiceAlert({
      text: "Build failed.",
      healthUrl: "http://alexs-mac-mini-3.local:4140/status",
      speakUrl: "http://alexs-mac-mini-3.local:4140/read",
      dedupeKey: "issue:BEA-192",
      now: new Date("2026-03-28T15:00:00.000Z"),
      fetchImpl,
    });

    const second = await attemptVoiceAlert({
      text: "Build failed.",
      healthUrl: "http://alexs-mac-mini-3.local:4140/status",
      speakUrl: "http://alexs-mac-mini-3.local:4140/read",
      dedupeKey: "issue:BEA-192",
      now: new Date("2026-03-28T15:05:00.000Z"),
      fetchImpl,
    });

    expect(first.outcome).toBe("spoke");
    expect(second.outcome).toBe("skipped_policy");
    expect(second.telemetry.deduped).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
