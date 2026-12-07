import type { BotRunner } from "./bot/runner.js";
import type { ControlLink } from "./control.js";

/** Wait for `p`, but at most `ms`. Tells whether it finished in time. */
export function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((res) => {
    const t = setTimeout(() => res(false), ms);
    const end = () => {
      clearTimeout(t);
      res(true);
    };
    p.then(end, end);
  });
}

/**
 * Before the agent exits: leave a running meeting and get its final status saved, or it stays
 * "live" forever. Both waits are limited, so stopping never hangs (systemd kills us after 90 s).
 */
export async function saveBeforeExit(
  bot: Pick<BotRunner, "busy" | "state" | "command" | "once">,
  control: Pick<ControlLink, "patchMeeting" | "updatesSent">,
  leaveMs = 15_000,
  saveMs = 5_000,
) {
  if (bot.busy) {
    const { meetingId, phase } = bot.state;
    const finished = new Promise((r) => bot.once("finished", r)); // main.ts saves the status on this event
    await bot.command({ type: "leave" }).catch(() => undefined);
    if (!(await within(finished, leaveMs)) && meetingId)
      void control.patchMeeting(meetingId, {
        status: phase === "in-meeting" || phase === "leaving" ? "done" : "failed",
        note: "The machine was stopped during the meeting",
      });
  }
  await within(control.updatesSent(), saveMs);
}
