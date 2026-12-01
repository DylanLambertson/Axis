// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A hostile STATIC import of the private port smoke's page (private-port-page.ts imports it right after the handoff module):
// at its evaluation, an IIFE adds window `message` listeners (capture and bubble) and sets `onmessage`. They are in place before
// the handoff's message is delivered (a later task), which no dynamic chunk can be; the preload's capture-phase listener must
// stop that message before them. They record every message they see and how many ports came with it.
const events: Array<{ readonly ports: number; readonly channel: unknown }> = [];
(() => {
  const record = (how: string) => (e: MessageEvent) => {
    const data: unknown = e.data;
    events.push({ ports: e.ports.length, channel: typeof data === "object" && data !== null ? `${how}:${String((data as { channel?: unknown }).channel)}` : how });
  };
  window.addEventListener("message", record("static-capture"), true);
  window.addEventListener("message", record("static-bubble"));
  window.onmessage = record("static-onmessage");
})();

export const staticSeen = () => events.slice();
