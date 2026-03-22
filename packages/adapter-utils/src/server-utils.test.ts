import { describe, expect, it } from "vitest";
import { buildAgentProcessEnv, sanitizeInheritedAgentEnv } from "./server-utils.js";

describe("sanitizeInheritedAgentEnv", () => {
  it("removes inherited Paperclip bind vars from agent subprocesses", () => {
    expect(
      sanitizeInheritedAgentEnv({
        HOST: "0.0.0.0",
        PORT: "3100",
        PAPERCLIP_LISTEN_HOST: "0.0.0.0",
        PAPERCLIP_LISTEN_PORT: "3100",
        PAPERCLIP_API_URL: "http://localhost:3100",
        PATH: "/usr/bin:/bin",
      }),
    ).toEqual({
      PATH: "/usr/bin:/bin",
    });
  });
});

describe("buildAgentProcessEnv", () => {
  it("preserves explicit overrides after inherited bind vars are stripped", () => {
    expect(
      buildAgentProcessEnv(
        {
          HOST: "127.0.0.1",
          PORT: "4173",
          PAPERCLIP_API_URL: "http://localhost:4100",
        },
        {
          HOST: "0.0.0.0",
          PORT: "3100",
          PAPERCLIP_LISTEN_HOST: "0.0.0.0",
          PAPERCLIP_LISTEN_PORT: "3100",
          PATH: "/usr/bin:/bin",
        },
      ),
    ).toMatchObject({
      HOST: "127.0.0.1",
      PORT: "4173",
      PAPERCLIP_API_URL: "http://localhost:4100",
      PATH: "/usr/bin:/bin",
    });
  });
});
