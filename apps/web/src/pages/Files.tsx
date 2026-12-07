import { useRef } from "react";
import { useAction, useApi, usePoll } from "../api";
import { fmtDay, fmtTime } from "../ui";

const size = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : b < 1024 ** 3 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${(b / 1024 ** 3).toFixed(1)} GB`);

/** Files between this computer and the desktop's Downloads folder. Shown while the machine is on. */
export function Files() {
  const { client } = useApi();
  const files = usePoll(() => client!.downloads(), 15_000);
  const { busy, run } = useAction();
  const picker = useRef<HTMLInputElement>(null);
  return (
    <section className="card">
      <div className="page-head">
        <h2>Files on the machine</h2>
        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => picker.current?.click()}>
          {busy ? "Working…" : "Send a file"}
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const list = [...(e.target.files ?? [])];
            e.target.value = "";
            if (list.length)
              void run(async () => {
                for (const f of list) await client!.sendFile(f.name, f);
                files.reload();
              }, "Sent. It's in Downloads on the desktop.");
          }}
        />
      </div>
      {files.error && <div className="error">{files.error}</div>}
      {files.data?.length === 0 && <div className="empty">The Downloads folder is empty. Files you send, and files you download in Chrome on the desktop, appear here.</div>}
      {files.data?.map((f) => (
        <div key={f.name} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            {f.name}
            <div className="sub">
              {size(f.bytes)} · {fmtDay(f.modifiedAt)} {fmtTime(f.modifiedAt)}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => run(async () => location.assign(await client!.downloadLink(f.name)))}>
              Save
            </button>
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => confirm(`Delete ${f.name} from the machine?`) && void run(async () => (await client!.deleteDownload(f.name), files.reload()), "Deleted")}>
              Delete
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
