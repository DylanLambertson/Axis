// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { constants, realpath as realpathCb } from "node:fs";
import { link as linkP, lstat as lstatP, open as openP, opendir, readlink, rename as renameP, unlink as unlinkP } from "node:fs/promises";

export type FileKind = "file" | "dir" | "symlink" | "other";
export interface FileStat {
  /** `dev:ino` as text: equality means the same file. */
  readonly id: string;
  readonly kind: FileKind;
  readonly nlink: number;
  readonly size: number;
  /** Modification and status-change times in nanoseconds, as text: with `id` and `size` they identify the contents of a file at a moment. */
  readonly mtime: string;
  readonly ctime: string;
  /** Permission bits (`mode & 0o7777`), where the file system reports them. */
  readonly mode?: number;
  /** The owner and group, where the file system reports them (the discard refuses a file it would give another owner). */
  readonly uid?: number;
  readonly gid?: number;
}
/** How a file is opened. No mode truncates: truncation happens only after the open was verified. */
export type OpenMode = "read" | "overwrite" | "create" | "upsert";

export interface BrokerFile {
  stat(): Promise<FileStat>;
  /** Up to `max` bytes from the start. */
  read(max: number): Promise<Buffer>;
  write(data: Uint8Array): Promise<void>;
  truncate(length: number): Promise<void>;
  /** Set the permission bits of the open file (the compare-and-swap keeps the replaced file's mode). */
  chmod?(mode: number): Promise<void>;
  /** The path the kernel reports for the open descriptor, where the platform offers one (Linux), else undefined. */
  fdPath(): Promise<string | undefined>;
  /** `fsync` of the descriptor (DC-4a). A file system without it cannot replace a file durably: the writers refuse. */
  sync?(): Promise<void>;
  close(): Promise<void>;
}

/** One entry of a directory, as the kernel returned its name (raw bytes on POSIX: a name need not be UTF-8). */
export interface DirEntryName {
  readonly raw: Buffer;
}

/** An open directory (DC-1a). Enumeration and child metadata go through the descriptor where the platform allows (Linux). */
export interface BrokerDir {
  stat(): Promise<FileStat>;
  fdPath(): Promise<string | undefined>;
  /** The names, in the kernel's order, through the descriptor on Linux. The caller bounds how many it takes. */
  names(): AsyncIterable<DirEntryName>;
  /** `/proc/self/fd/<fd>` of this handle on Linux: the base of a one-name, kernel-resolved lookup in this directory. */
  childBase(): string | undefined;
  /** `lstat` of a child, never following it: through the descriptor on Linux, by path elsewhere. */
  lstatChild(raw: Buffer): Promise<FileStat>;
  /** `fsync` of the directory through this handle (DC-4a: a rename in it is durable after this). */
  sync?(): Promise<void>;
  close(): Promise<void>;
}

/** The file system as the containment code sees it. Tests wrap it to interleave a swap between check and use. */
export interface BrokerFs {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<FileStat>;
  open(path: string, mode: OpenMode): Promise<BrokerFile>;
  /** For the compare-and-swap (`swap.ts`); a file system without them cannot swap (refused `fs-error`). */
  rename?(from: string, to: string): Promise<void>;
  /** A new name for an existing file; fails `EEXIST` when `to` exists (the atomic no-clobber create). */
  link?(existing: string, to: string): Promise<void>;
  unlink?(path: string): Promise<void>;
  /** The text of a symlink, never followed (DC-1a's walk reads a link one name at a time). */
  readlink?(path: string): Promise<string>;
  /** Opens a directory `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` (DC-1a). A file system without it cannot list (`fs-error`). */
  openDir?(path: string): Promise<BrokerDir>;
  /** Opens a directory `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`, `fsync`s it and closes it (DC-4a, the legacy swap's step 5). */
  syncDir?(path: string): Promise<void>;
}

type Stats = { dev: bigint; ino: bigint; mode: bigint; nlink: bigint; size: bigint; uid: bigint; gid: bigint; mtimeNs: bigint; ctimeNs: bigint; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean };

function toStat(s: Stats): FileStat {
  const kind: FileKind = s.isSymbolicLink() ? "symlink" : s.isDirectory() ? "dir" : s.isFile() ? "file" : "other";
  return { id: `${s.dev}:${s.ino}`, kind, nlink: Number(s.nlink), size: Number(s.size), mtime: String(s.mtimeNs), ctime: String(s.ctimeNs), mode: Number(s.mode & 0o7777n), uid: Number(s.uid), gid: Number(s.gid) };
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;

function flagsFor(mode: OpenMode): number {
  switch (mode) {
    case "read":
      return constants.O_RDONLY | NOFOLLOW | NONBLOCK;
    case "overwrite":
      return constants.O_WRONLY | NOFOLLOW | NONBLOCK;
    case "create":
      return constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW | NONBLOCK;
    case "upsert":
      return constants.O_WRONLY | constants.O_CREAT | NOFOLLOW | NONBLOCK;
  }
}

export const nodeBrokerFs: BrokerFs = {
  realpath: (p) =>
    new Promise((resolve, reject) => {
      realpathCb.native(p, (e, r) => (e === null ? resolve(r) : reject(e)));
    }),
  rename: (from, to) => renameP(from, to),
  link: (existing, to) => linkP(existing, to),
  unlink: (p) => unlinkP(p),
  readlink: (p) => readlink(p),
  async openDir(p) {
    const fh = await openP(p, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
    const linux = process.platform === "linux";
    const base = (): string => (linux ? `/proc/self/fd/${fh.fd}` : p);
    const child = (raw: Buffer): Buffer => Buffer.concat([Buffer.from(`${base()}/`), raw]);
    return {
      async stat() {
        return toStat((await fh.stat({ bigint: true })) as unknown as Stats);
      },
      childBase: () => (linux ? `/proc/self/fd/${fh.fd}` : undefined),
      async fdPath() {
        if (!linux) return undefined;
        try {
          return await readlink(`/proc/self/fd/${fh.fd}`);
        } catch {
          return undefined;
        }
      },
      async *names() {
        const dir = await opendir(base(), { encoding: "buffer", bufferSize: 64 } as unknown as Parameters<typeof opendir>[1]);
        try {
          for await (const d of dir) yield { raw: (d as unknown as { name: Buffer }).name };
        } finally {
          await dir.close().catch(() => undefined);
        }
      },
      async lstatChild(raw) {
        return toStat((await lstatP(child(raw), { bigint: true })) as unknown as Stats);
      },
      sync: () => fh.sync(),
      close: () => fh.close(),
    };
  },
  async syncDir(p) {
    const fh = await openP(p, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  },
  async lstat(p) {
    return toStat((await lstatP(p, { bigint: true })) as unknown as Stats);
  },
  async open(p, mode) {
    // 0o600: a created file is private to the user; git applies the repository's modes when it checks files out.
    const fh = await openP(p, flagsFor(mode), 0o600);
    return {
      async stat() {
        return toStat((await fh.stat({ bigint: true })) as unknown as Stats);
      },
      async read(max) {
        const buf = Buffer.allocUnsafe(max);
        let got = 0;
        while (got < max) {
          const { bytesRead } = await fh.read(buf, got, max - got, got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        return buf.subarray(0, got);
      },
      async write(data) {
        let off = 0;
        while (off < data.length) {
          const { bytesWritten } = await fh.write(data, off, data.length - off, off);
          off += bytesWritten;
        }
      },
      truncate: (n) => fh.truncate(n),
      chmod: (m) => fh.chmod(m),
      sync: () => fh.sync(),
      async fdPath() {
        if (process.platform !== "linux") return undefined;
        try {
          return await readlink(`/proc/self/fd/${fh.fd}`);
        } catch {
          return undefined;
        }
      },
      close: () => fh.close(),
    };
  },
};
