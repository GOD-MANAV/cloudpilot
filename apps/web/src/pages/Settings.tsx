import { ACCENTS, VM_SIZES, hoursLeftAt, type AgentSettings, type ThemeName, type VmSize } from "@cloudpilot/shared";
import { useEffect, useState } from "react";
import { useApi, useAction, usePoll } from "../api";
import { CreditCard } from "../credit";

function SizeSelect({ label, value, deployed, disabled, onChange }: { label: string; value: string; deployed: string; disabled: boolean; onChange: (s: string) => void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {!(deployed in VM_SIZES) && <option value={deployed}>As set up ({deployed})</option>}
        {Object.entries(VM_SIZES).map(([k, v]) => (
          <option key={k} value={k}>
            {v.label} · ${v.usdPerHour.toFixed(3)}/h{k === deployed ? " · as set up" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Settings() {
  const { client, theme, accent, setTheme, setAccent, signOut } = useApi();
  const vm = usePoll(() => client!.vmStatus(), 20_000);
  const running = vm.data?.power === "running" && vm.data.agentHealthy;
  const profiles = usePoll(() => client!.vmProfiles(), 0);
  const usage = usePoll(() => client!.usage(), 60_000);
  const cs = usePoll(() => client!.controlSettings(), 0);
  const settings = usePoll(running ? () => client!.getSettings() : null, 0, [running]);
  const google = usePoll(running ? () => client!.googleStatus() : null, 0, [running]);
  const accounts = usePoll(running ? () => client!.accounts() : null, 0, [running]);
  const { busy, run } = useAction();
  const [s, setS] = useState<AgentSettings | null>(null);
  useEffect(() => setS(settings.data), [settings.data]);

  const save = (patch: Partial<AgentSettings>) => run(async () => setS(await client!.putSettings(patch)), "Saved");

  return (
    <>
      <header className="page-head">
        <h1>Settings</h1>
        <button className="btn btn-secondary" onClick={signOut}>
          Sign out
        </button>
      </header>

      <section className="card">
        <h2>Appearance</h2>
        <div style={{ display: "flex", gap: 20, flexWrap: "wrap", alignItems: "center" }}>
          <div className="seg" role="radiogroup" aria-label="Theme">
            {(["dark", "light", "amoled"] as ThemeName[]).map((t) => (
              <button key={t} role="radio" aria-checked={theme === t} onClick={() => setTheme(t)}>
                {t === "amoled" ? "AMOLED" : t[0]!.toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          <div role="radiogroup" aria-label="Accent colour" style={{ display: "flex", gap: 10 }}>
            {ACCENTS.map((a) => (
              <button
                key={a.value}
                role="radio"
                aria-checked={accent === a.value}
                aria-label={a.name}
                onClick={() => setAccent(a.value)}
                style={{ width: 34, height: 34, borderRadius: "50%", padding: 0, background: a.value, border: `3px solid ${accent === a.value ? "var(--text)" : "var(--surface)"}` }}
              />
            ))}
          </div>
        </div>
      </section>

      <CreditCard />

      <section className="card">
        <h2>Machine</h2>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <span className="sub" style={{ flex: "1 1 220px" }}>
            {vm.data ? `Current size: ${VM_SIZES[vm.data.size as VmSize]?.label ?? vm.data.size}` : ""}
          </span>
          <button className="btn btn-secondary" disabled={busy} onClick={() => confirm("Allow starting past this month's budget?") && run(() => client!.overrideBudget(), "Budget override on for this month")}>
            Allow over budget this month
          </button>
        </div>
        {cs.data && (
          <div style={{ display: "grid", gap: 10, borderTop: "1px solid var(--surface2)", paddingTop: 10 }}>
            <span className="sub">
              The machine is off unless you start it. These are the only ways it starts or stays on by itself.
            </span>
            <label style={{ display: "flex", gap: 10, alignItems: "center", justifyContent: "space-between" }}>
              <span>
                <b>New meetings start the machine by themselves</b>
                <br />
                <span className="sub">Off: meetings are only scheduled; press Join now when you want it. Each meeting can still be switched on.</span>
              </span>
              <button
                className="switch"
                role="switch"
                aria-checked={cs.data.autoStartNewMeetings}
                aria-label="New meetings start the machine by themselves"
                disabled={busy}
                onClick={() => run(async () => (await client!.setControlSettings({ autoStartNewMeetings: !cs.data!.autoStartNewMeetings }), cs.reload()), "Saved")}
              />
            </label>
            <label className="field" style={{ maxWidth: 320 }}>
              <span>Safety stop: turn off after running this long (never during a meeting)</span>
              <select
                value={cs.data.maxRunHours}
                disabled={busy}
                onChange={(e) => run(async () => (await client!.setControlSettings({ maxRunHours: Number(e.target.value) }), cs.reload()), "Saved")}
              >
                {[2, 4, 6, 8, 12, 24, 0].map((h) => (
                  <option key={h} value={h}>
                    {h === 0 ? "No limit" : `${h} hours`}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        <details style={{ borderTop: "1px solid var(--surface2)", paddingTop: 10 }}>
          <summary style={{ cursor: "pointer", fontWeight: 600 }}>Advanced: machine size</summary>
          <span className="sub" style={{ display: "block", margin: "8px 0" }}>
            The machine switches to the right size each time it starts. A running machine keeps its size until it next starts.
          </span>
          {cs.data && (
            <label className="field" style={{ maxWidth: 320, marginBottom: 10 }}>
              <span>Processor to try first (if Azure has no room, Start uses the other)</span>
              <select
                value={cs.data.cpu}
                disabled={busy}
                onChange={(e) => run(async () => (await client!.setControlSettings({ cpu: e.target.value as "any" | "amd" | "intel" }), cs.reload()), "Saved")}
              >
                <option value="any">Any free (default)</option>
                <option value="amd">AMD</option>
                <option value="intel">Intel</option>
              </select>
            </label>
          )}
          {profiles.data && (
            <div className="grid">
              <SizeSelect
                label="When you start it (AI links, terminal, builds)"
                value={profiles.data.dev}
                deployed={profiles.data.deployed}
                disabled={busy}
                onChange={(dev) => run(async () => (await client!.setVmProfiles({ dev }), profiles.reload()), "Saved. Applies on next start")}
              />
              <SizeSelect
                label="For meetings (default: the size it was set up with)"
                value={profiles.data.meetings}
                deployed={profiles.data.deployed}
                disabled={busy}
                onChange={(meetings) => run(async () => (await client!.setVmProfiles({ meetings }), profiles.reload()), "Saved. Applies on next start")}
              />
            </div>
          )}
          {profiles.data && usage.data && hoursLeftAt(profiles.data.dev, usage.data) !== null && (
            <span className="sub" style={{ display: "block", marginTop: 8 }}>
              At your work size, the rest of this month's budget covers about {Math.floor(hoursLeftAt(profiles.data.dev, usage.data)!)} hours.
            </span>
          )}
          {profiles.data && vm.data?.power === "running" && vm.data.size !== profiles.data.dev && (
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginTop: 10 }}>
              <span className="sub" style={{ flex: "1 1 220px" }}>
                It's running at {VM_SIZES[vm.data.size as VmSize]?.label ?? vm.data.size} now.
              </span>
              <button
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={() =>
                  confirm("Restart the machine at your work size? Running commands and terminals stop; it's back in about 2 minutes.") &&
                  run(async () => (await client!.vmRestart("dev"), vm.reload()), "Restarting at the new size")
                }
              >
                Restart at this size
              </button>
            </div>
          )}
          <span className="sub" style={{ display: "block", marginTop: 8 }}>
            Bigger sizes use your budget faster. Azure for Students may refuse sizes above 4 vCPU without a quota increase; meetings then start at the current size.
          </span>
        </details>
      </section>

      {!running ? (
        <div className="empty">Start the machine to change the photo shown when camera is on, Google Drive, email and meeting settings. They're saved on the machine.</div>
      ) : (
        s && (
          <>
            <section className="card">
              <h2>Turning off by itself</h2>
              <div className="grid">
                <label className="field">
                  <span>Stop when idle after</span>
                  <select value={s.idleMinutes ?? 20} disabled={busy} onChange={(e) => void save({ idleMinutes: Number(e.target.value) })}>
                    {[10, 20, 30, 60, 120, 0].map((n) => (
                      <option key={n} value={n}>
                        {n === 0 ? "Never" : `${n} minutes`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>When kept on, still stop after idle for</span>
                  <select value={s.keepOnIdleMinutes ?? 60} disabled={busy} onChange={(e) => void save({ keepOnIdleMinutes: Number(e.target.value) })}>
                    {[30, 60, 120, 240, 0].map((n) => (
                      <option key={n} value={n}>
                        {n === 0 ? "Never" : n < 60 ? `${n} minutes` : `${n / 60} hour${n === 60 ? "" : "s"}`}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </section>

            <section className="card">
              <h2>Meeting accounts</h2>
              <span className="sub">
                Sign in to Google, Microsoft or Zoom once in the machine's own Chrome. The bot then joins as you, including org-only meetings. Your passwords never touch CloudPilot.
              </span>
              {(accounts.data ?? []).map((a) => (
                <div key={a.platform} style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", borderTop: "1px solid var(--surface2)", paddingTop: 10 }}>
                  <div style={{ flex: "1 1 220px" }}>
                    <div style={{ fontWeight: 600 }}>{a.name}</div>
                    <span className={`chip ${a.signedIn ? "ok" : a.signedIn === false ? "warn" : ""}`}>
                      {a.signedIn ? "Signed in" : a.signedIn === false ? "Sign-in needed" : "Not checked"}
                    </span>
                  </div>
                  <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => run(async () => (await client!.signInAccount(a.platform), window.open(await client!.desktopUrl(), "_blank", "noopener")))}>
                    Sign in on the machine
                  </button>
                  <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => run(async () => (await client!.checkAccount(a.platform), accounts.reload()))}>
                    Check
                  </button>
                </div>
              ))}
            </section>

            <section className="card">
              <h2>Photo shown when camera is on</h2>
              <span className="sub">Used when a meeting is set to “My photo”.</span>
              <div className="grid">
                <label className="field">
                  <span>Upload from this computer</span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg"
                    style={{ paddingTop: 9 }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void run(() => client!.uploadPresenceImage(f, f.type === "image/png" ? "image/png" : "image/jpeg"), "Photo updated");
                    }}
                  />
                </label>
                <form
                  className="field"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const input = e.currentTarget.elements.namedItem("photoLink") as HTMLInputElement;
                    void run(async () => {
                      await client!.presenceImageFromLink(input.value.trim());
                      input.value = "";
                    }, "Photo updated");
                  }}
                >
                  <span>Or use a link (direct image, or Google Drive / Dropbox shared as “Anyone with the link”)</span>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input name="photoLink" type="url" required pattern="https://.*" placeholder="https://drive.google.com/file/d/…" style={{ flex: 1 }} />
                    <button className="btn btn-secondary" disabled={busy}>
                      Use link
                    </button>
                  </div>
                </form>
              </div>
            </section>

            <form
              className="card"
              onSubmit={(e) => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                void save({
                  google: { clientId: String(fd.get("cid")), clientSecret: String(fd.get("csec")) || "••••" },
                  emailTo: String(fd.get("to")) || undefined,
                });
              }}
            >
              <h2>Google Drive and Gmail</h2>
              <span className="sub">
                Use your own Google Cloud OAuth client (Web application). Redirect URI: <code>{google.data?.redirectUri}</code>. Publish the consent screen so access doesn't expire after 7 days.
              </span>
              <div className="grid">
                <label className="field">
                  <span>Client ID</span>
                  <input name="cid" defaultValue={s.google?.clientId ?? ""} required />
                </label>
                <label className="field">
                  <span>Client secret</span>
                  <input name="csec" type="password" placeholder={s.google ? "•••• (unchanged)" : ""} />
                </label>
                <label className="field">
                  <span>Send notes to</span>
                  <input name="to" type="email" defaultValue={s.emailTo ?? ""} placeholder={google.data?.email ?? "you@example.com"} />
                </label>
              </div>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                <button className="btn btn-secondary" disabled={busy}>
                  Save
                </button>
                {google.data?.connected ? (
                  <>
                    <span className="chip ok">Connected{google.data.email ? ` · ${google.data.email}` : ""}</span>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => run(async () => (await client!.googleDisconnect(), google.reload()), "Disconnected")}>
                      Disconnect
                    </button>
                  </>
                ) : (
                  <button type="button" className="btn btn-primary" disabled={busy || !s.google} onClick={() => run(async () => window.open((await client!.googleConnect()).url, "_blank", "noopener"))}>
                    Connect Google
                  </button>
                )}
              </div>
              {google.data?.connected && (
                <>
                  <span className="sub">
                    Screenshots go to a folder per meeting, named with date, time and title. You can move or rename the “CloudPilot” folder anywhere in My Drive.
                  </span>
                  {google.data.folderUrl && (
                    <a className="btn btn-secondary" style={{ alignSelf: "flex-start" }} href={google.data.folderUrl} target="_blank" rel="noopener noreferrer">
                      Open folder in Drive
                    </a>
                  )}
                </>
              )}
            </form>

            <form
              className="card"
              onSubmit={(e) => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                void save({
                  smtp: {
                    host: String(fd.get("host")),
                    port: Number(fd.get("port")),
                    secure: Number(fd.get("port")) === 465,
                    user: String(fd.get("user")),
                    pass: String(fd.get("pass")) || "••••",
                  },
                });
              }}
            >
              <h2>Email without Google (SMTP)</h2>
              <div className="grid">
                <label className="field">
                  <span>Server</span>
                  <input name="host" defaultValue={s.smtp?.host ?? "smtp.gmail.com"} required />
                </label>
                <label className="field">
                  <span>Port</span>
                  <input name="port" type="number" defaultValue={s.smtp?.port ?? 465} required />
                </label>
                <label className="field">
                  <span>Username</span>
                  <input name="user" defaultValue={s.smtp?.user ?? ""} required />
                </label>
                <label className="field">
                  <span>App password</span>
                  <input name="pass" type="password" placeholder={s.smtp ? "•••• (unchanged)" : ""} />
                </label>
              </div>
              <button className="btn btn-secondary" style={{ alignSelf: "flex-start" }} disabled={busy}>
                Save SMTP
              </button>
            </form>

            <section className="card">
              <div className="page-head">
                <h2>Auto-leave when people go</h2>
                <button
                  className="switch"
                  role="switch"
                  aria-checked={s.autoLeave.enabled}
                  aria-label="Auto-leave when people go"
                  onClick={() => save({ autoLeave: { ...s.autoLeave, enabled: !s.autoLeave.enabled } })}
                />
              </div>
              <span className="sub">
                Besides leaving when the meeting ends, CloudPilot leaves once only a few people remain. Handy when the host forgets to end a Teams
                call.
              </span>
              <div className="grid">
                <label className="field">
                  <span>Leave when this many or fewer remain</span>
                  <select value={s.autoLeave.minPeople} disabled={!s.autoLeave.enabled} onChange={(e) => save({ autoLeave: { ...s.autoLeave, minPeople: Number(e.target.value) } })}>
                    {[1, 2, 3, 4, 5, 8, 10].map((n) => (
                      <option key={n} value={n}>
                        {n} {n === 1 ? "(only me)" : "people"}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>…or when headcount drops to</span>
                  <select value={s.autoLeave.dropFraction} disabled={!s.autoLeave.enabled} onChange={(e) => save({ autoLeave: { ...s.autoLeave, dropFraction: Number(e.target.value) } })}>
                    {[0.1, 0.2, 0.25, 0.33, 0.5].map((n) => (
                      <option key={n} value={n}>
                        {Math.round(n * 100)}% of the peak
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>For at least</span>
                  <select value={s.autoLeave.graceMinutes} disabled={!s.autoLeave.enabled} onChange={(e) => save({ autoLeave: { ...s.autoLeave, graceMinutes: Number(e.target.value) } })}>
                    {[1, 2, 3, 5, 10].map((n) => (
                      <option key={n} value={n}>
                        {n} min
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Ignore the first</span>
                  <select value={s.autoLeave.warmupMinutes} disabled={!s.autoLeave.enabled} onChange={(e) => save({ autoLeave: { ...s.autoLeave, warmupMinutes: Number(e.target.value) } })}>
                    {[0, 5, 10, 15, 20].map((n) => (
                      <option key={n} value={n}>
                        {n} min (people still joining)
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </section>

            <section className="card">
              <h2>Phone notifications</h2>
              {(
                [
                  ["joined", "Bot joined a meeting"],
                  ["waitingRoom", "Waiting to be admitted"],
                  ["finished", "Meeting finished + notes sent"],
                  ["aiActivity", "An AI started using the machine"],
                  ["machineOn", "Machine still on (every 2 hours)"],
                ] as const
              ).map(([k, label]) => (
                <div key={k} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                  <span>{label}</span>
                  <button className="switch" role="switch" aria-checked={s.notify[k]} aria-label={label} onClick={() => save({ notify: { ...s.notify, [k]: !s.notify[k] } })} />
                </div>
              ))}
            </section>

            <section className="card">
              <h2>Privacy</h2>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <span>Hide meeting titles in notifications (they pass through ntfy.sh and Expo)</span>
                <button className="switch" role="switch" aria-checked={s.privateNotifications} aria-label="Hide meeting titles in notifications" onClick={() => save({ privateNotifications: !s.privateNotifications })} />
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <span>Tell participants in the meeting chat when recording starts</span>
                <button className="switch" role="switch" aria-checked={s.announceRecording} aria-label="Announce recording in chat" onClick={() => save({ announceRecording: !s.announceRecording })} />
              </div>
              <label className="field">
                <span>Recording notice</span>
                <input maxLength={300} defaultValue={s.recordingNotice} onBlur={(e) => e.target.value && e.target.value !== s.recordingNotice && save({ recordingNotice: e.target.value })} />
              </label>
            </section>

            <section className="card">
              <h2>Defaults</h2>
              <div className="grid">
                <label className="field">
                  <span>Recording frames per second</span>
                  <select value={s.recordingFps} onChange={(e) => save({ recordingFps: Number(e.target.value) })}>
                    {[4, 8, 12, 15, 24].map((n) => (
                      <option key={n} value={n}>
                        {n} fps{n <= 8 ? " · light on CPU" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Delete local recordings after upload</span>
                  <select value={s.pruneAfterDays} onChange={(e) => save({ pruneAfterDays: Number(e.target.value) })}>
                    {[0, 1, 3, 7, 30].map((n) => (
                      <option key={n} value={n}>
                        {n === 0 ? "Never" : `${n} days`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Guest name</span>
                  <input defaultValue={s.defaultGuestName} onBlur={(e) => e.target.value !== s.defaultGuestName && save({ defaultGuestName: e.target.value })} />
                </label>
              </div>
            </section>
          </>
        )
      )}
    </>
  );
}
