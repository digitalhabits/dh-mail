"use client";

/**
 * What stands in for a part of the page that failed to draw.
 *
 * React takes the whole page away when a component throws and nothing
 * catches it: one message with a bad character code left an empty window,
 * and Save Diagnostics, which is part of the page, went with it. So each
 * message, each row and the reading pane has a boundary of its own, and the
 * window has one round everything.
 *
 * The log gets the kind of the error and the part, never its message: a
 * message can quote the mail.
 */

import * as React from "react";
import { buildDiagnosticsReport, diagEvent, diagTime } from "@/lib/mail/diagnostics";
import { mailSay } from "@/lib/mail/i18n-strings";
import { tauriInvoke } from "@/lib/mail/store/tauri";

type Part = "message" | "row" | "pane" | "window";

export class MailErrorBoundary extends React.Component<
  { part: Part; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    diagEvent("a part could not be drawn", {
      part: this.props.part,
      error: error instanceof Error ? error.name : "unknown",
    });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.part === "window") return <WindowFailed />;
    const say =
      this.props.part === "message"
        ? mailSay("messageNotDrawn")
        : this.props.part === "row"
          ? mailSay("rowNotDrawn")
          : mailSay("paneNotDrawn");
    return (
      <p role="alert" data-mail-not-drawn={this.props.part} className="px-5 py-3 text-xs text-stone-500">
        {say}
      </p>
    );
  }
}

/** The window's own notice. It uses nothing of the page, which is gone. */
function WindowFailed() {
  const [saved, setSaved] = React.useState<"" | "saved" | "failed">("");
  const invoke = tauriInvoke();
  const save = async () => {
    if (!invoke) return;
    const now = new Date();
    try {
      const log = String((await invoke("mail_diagnostics_log", {})) ?? "");
      const text = buildDiagnosticsReport({
        app: "Digital Habits Mail",
        version: "see the log",
        os: "see the log",
        madeAt: now,
        mailboxes: [],
        log,
      });
      const fileName = `Mail diagnostics ${diagTime(now).slice(0, 10)}.txt`;
      if (await invoke("mail_diagnostics_save", { text, fileName })) setSaved("saved");
    } catch {
      setSaved("failed");
    }
  };
  return (
    <main role="alert" className="flex h-screen flex-col items-center justify-center gap-4 px-8 text-center">
      <h1 className="text-lg font-semibold">{mailSay("windowNotDrawn")}</h1>
      <p className="max-w-md text-sm">{mailSay("windowNotDrawnBody")}</p>
      <div className="flex gap-3">
        <button
          type="button"
          className="rounded-control border px-4 py-2 text-sm font-semibold"
          onClick={() => window.location.reload()}
        >
          {mailSay("windowReload")}
        </button>
        {invoke ? (
          <button type="button" className="rounded-control border px-4 py-2 text-sm" onClick={() => void save()}>
            {mailSay("windowSaveDiagnostics")}
          </button>
        ) : null}
      </div>
      {saved ? (
        <p className="text-sm">{mailSay(saved === "saved" ? "windowDiagnosticsSaved" : "windowDiagnosticsFailed")}</p>
      ) : null}
    </main>
  );
}
