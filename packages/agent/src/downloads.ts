import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, statfs } from "node:fs/promises";
import { extname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** A plain file name: nothing that leaves the folder, hides the file or breaks a header. */
export function cleanName(name: string): string {
  const n = name.replace(/[/\\\p{Cc}]/gu, "_").replace(/^[.\s]+/, "").trim() || "file";
  const ext = extname(n);
  const stem = [...n.slice(0, n.length - ext.length)];
  const end = [...ext].slice(0, 20).join("");
  // Linux allows 255 bytes; leave room for " (2)".
  while (Buffer.byteLength(stem.join("") + end) > 240) stem.pop();
  return stem.join("") + end;
}

/** The desktop's Downloads folder: what the phone sends lands here, and so does what Chrome downloads. */
export class Downloads {
  constructor(readonly dir: string) {}

  async list() {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const files = await Promise.all(
      names.map(async (name) => {
        const s = await this.file(name);
        return s && { name, bytes: s.size, modifiedAt: s.mtime.toISOString() };
      }),
    );
    return files.filter((f) => !!f).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  /** The file's details, or null when there's no such visible file in the folder itself. */
  async file(name: string) {
    // Chrome's unfinished downloads and our own are no use to anyone yet.
    if (!name || /[/\\]|^\.|\.crdownload$/.test(name)) return null;
    const s = await lstat(join(this.dir, name)).catch(() => null);
    return s?.isFile() ? s : null;
  }

  /** "notes.pdf", or "notes (1).pdf" when that's taken. */
  private async freePath(wanted: string): Promise<string> {
    const name = cleanName(wanted);
    const ext = extname(name);
    for (let i = 0; ; i++) {
      const path = join(this.dir, i ? `${name.slice(0, name.length - ext.length)} (${i})${ext}` : name);
      if (!(await lstat(path).catch(() => null))) return path;
    }
  }

  /** `write` fills a hidden file, which gets its own name only once it's complete. */
  async add(wanted: string, write: (part: string) => Promise<unknown>): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const part = join(this.dir, `.${randomBytes(8).toString("hex")}.part`);
    try {
      await write(part);
      const path = await this.freePath(wanted);
      await rename(part, path);
      return path;
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
  }

  /** Save an upload of `bytes` (0 when the sender doesn't say). */
  upload(wanted: string, body: Readable, bytes: number, onData: () => void): Promise<string> {
    return this.add(wanted, async (part) => {
      const fs = await statfs(this.dir);
      // A full disk would stop the whole machine from working, so keep 1 GB free.
      const room = fs.bavail * fs.bsize - 1024 ** 3;
      const check = (n: number) => {
        if (n > room) throw Object.assign(new Error("Not enough free space on the machine for this file"), { statusCode: 413 });
      };
      check(bytes);
      let got = 0;
      await pipeline(
        body,
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            check((got += chunk.length));
            onData();
            yield chunk;
          }
        },
        createWriteStream(part),
      );
    });
  }
}
