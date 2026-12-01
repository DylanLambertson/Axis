// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A hostile module-like chunk for the private port smoke (private-port-page.ts loads it by dynamic import, as the module table
// loads a module): at its evaluation it adds window `message` listeners (capture and bubble) and sets `onmessage`, recording
// every message it sees and how many ports came with it. Main's answers and the preload's port must never reach it.
const events: Array<{ readonly ports: number; readonly channel: unknown }> = [];
const record = (how: string) => (e: MessageEvent) => {
  const data: unknown = e.data;
  events.push({ ports: e.ports.length, channel: typeof data === "object" && data !== null ? `${how}:${String((data as { channel?: unknown }).channel)}` : how });
};
window.addEventListener("message", record("capture"), true);
window.addEventListener("message", record("bubble"));
window.onmessage = record("onmessage");

export const seen = () => events.slice();
