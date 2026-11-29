// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A child for test/backup-store-crash.test.ts: opens the store in <dataDir> and puts one blob, exiting abruptly (no
// cleanup, no finally) right after the named step, as a killed daemon would.
import { acquireInstanceLock } from "@axis/audit";
import { openBackupStore } from "../src/bindings/backup-store.js";
import { nodeBrokerFs, type BrokerFile, type BrokerFs } from "../src/bindings/files-fs.js";

const [dataDir, step] = process.argv.slice(2) as [string, string];
const die = (at: string): void => {
  if (at === step) process.kill(process.pid, "SIGKILL");
};
const openDir = nodeBrokerFs.openDir as NonNullable<BrokerFs["openDir"]>;
const fs: BrokerFs = {
  ...nodeBrokerFs,
  async open(p, m) {
    const f = await nodeBrokerFs.open(p, m);
    if (m !== "create") return f;
    die("created");
    const t: BrokerFile = {
      ...f, stat: () => f.stat(), read: (n) => f.read(n), fdPath: () => f.fdPath(), close: () => f.close(), truncate: (n) => f.truncate(n),
      write: async (b) => (await f.write(b), die("written")),
      sync: async () => (await (f.sync as () => Promise<void>)(), die("synced")),
    };
    return t;
  },
  link: async (a, b) => (await (nodeBrokerFs.link as NonNullable<BrokerFs["link"]>)(a, b), die("linked")),
  unlink: async (p) => (await (nodeBrokerFs.unlink as NonNullable<BrokerFs["unlink"]>)(p), die("unlinked")),
  openDir: async (p) => {
    const d = await openDir(p);
    return { ...d, sync: async () => (await (d.sync as () => Promise<void>)(), die("dir-synced")) };
  },
};
const store = await openBackupStore(dataDir, { lock: acquireInstanceLock(dataDir), uid: process.getuid?.(), platform: "linux", fs });
await store.put("AAAAAAAAAAAAAAAAAAAAAA", "ffffffffffffffffffffff", Buffer.alloc(200_000, 0x61));
process.kill(process.pid, "SIGKILL");
