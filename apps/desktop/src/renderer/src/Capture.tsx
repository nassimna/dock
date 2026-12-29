import { Button } from "@/components/ui/button";
import { DateTimePicker } from "@/components/ui/date-time-picker";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import { useEffect, useRef, useState } from "react";
import { CalendarDays, CircleCheck, CornerDownLeft, NotebookPen, SlidersHorizontal } from "lucide-react";
import { dateTimeInput, localDate, taskPropertiesSchema, type Item, type Snapshot, type TaskProperties } from "@rivnote/contracts";
import { parseTaskText } from "./lib/tasks";
import { RecognizedTokens, Shortcut, todaySchedule } from "./components";
import { errorMessage, useLocalDraft, type Act, type Dispatch, type DraftOf } from "./state";

export function Capture({ dispatch, act, snapshot, inline, restored }: {
  restored?: DraftOf<"capture">;
  dispatch: Dispatch;
  snapshot: Snapshot;
  act: Act;
  inline?: { today: boolean; priority: boolean; projectId: string | null };
}) {
  const [kind, setKind] = useState<Item["kind"]>(restored?.mode ?? "task");
  const [text, setText] = useState(restored?.text ?? "");
  const [baseSpace, setSpace] = useState<Item["space"]>(restored?.space ?? "Inbox");
  const [basePriority, setPriority] = useState<TaskProperties['priority']>(restored?.priority ?? 4);
  const [baseProjectId, setProjectId] = useState<string | null>(restored?.projectId ?? null);
  const [baseScheduled, setScheduled] = useState(restored?.scheduled ?? "");
  const [showSchedule, setShowSchedule] = useState(restored?.showSchedule ?? false);
  const [showOptions, setShowOptions] = useState(restored?.showOptions ?? false);
  const [failure, setFailure] = useState("");
  const [savedMessage, setSavedMessage] = useState(restored ? "Draft restored" : "");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [manual, setManual] = useState(new Set<string>(restored?.manual));
  const [ignored, setIgnored] = useState<string[]>(restored?.ignored ?? []);
  const draft = useLocalDraft(text ? {
    kind: "capture", mode: kind, text, space: baseSpace, priority: basePriority, projectId: baseProjectId,
    scheduled: baseScheduled, showOptions, showSchedule, manual: [...manual], ignored,
  } : null, restored?.token);
  const input = useRef<HTMLTextAreaElement>(null);
  const [first = "", ...rest] = text.trim().split("\n");
  let parsed: ReturnType<typeof parseTaskText> | undefined;
  let parseError = "";
  if (kind === "task" && first) {
    try { parsed = parseTaskText(first, snapshot.workspace, new Date(), ignored); }
    catch (error) { parseError = errorMessage(error); }
  }
  const space = kind === "task" ? "Inbox" : baseSpace;
  const priority = manual.has("priority") ? basePriority : parsed?.task.priority ?? basePriority;
  const projectId = manual.has("projectId") ? baseProjectId : parsed?.task.projectId ?? baseProjectId;
  const scheduled = !manual.has("scheduled") && parsed?.scheduledAt ? dateTimeInput(parsed.scheduledAt) : baseScheduled;
  function editText(value: string) {
    if (inline && value && !text) {
      setPriority(inline.priority ? 1 : 4);
      setProjectId(inline.projectId);
      setScheduled(inline.today ? dateTimeInput(todaySchedule()) : "");
    }
    if (!value) {
      setIgnored([]);
      if (inline) {
        setPriority(4); setProjectId(null); setScheduled(""); setManual(new Set());
        setShowOptions(false); setShowSchedule(false);
      }
    }
    setText(value);
    setFailure("");
    setSavedMessage("");
  }
  const project = snapshot.workspace.projects.find(project => project.id === (!text && inline ? inline.projectId : projectId));
  const destination = kind === "note" ? space : project?.name ??
    (!text && inline?.today ? "Today" : priority === 1 || !text && inline?.priority ? "Starred" : "All tasks");
  const native = !inline;
  const modifier = snapshot.system.platform === "darwin" ? "⌘" : "Ctrl+";
  const isTask = kind === "task";
  const when = isTask && scheduled ? new Date(scheduled) : null;
  const showTime = when && (when.getHours() !== 23 || when.getMinutes() !== 59);
  const dateLabel = when && !showTime && localDate(when) === localDate() ? "Today" : when?.toLocaleString(undefined, {
    month: "short", day: "numeric", ...(showTime ? { hour: "numeric", minute: "2-digit" } : {}),
  });
  useEffect(() => window.rivnote.onBeforeUpdate(async () => {
    if (text.trim()) throw new Error("Save or clear your quick capture draft before restarting Rivnote.");
  }), [text]);
  useEffect(() => native ? window.rivnote.onCapture(() => input.current?.focus()) : undefined, [native]);
  useEffect(() => {
    if (!busy && (native || savedMessage)) input.current?.focus();
  }, [busy]);
  useEffect(() => {
    if (!native) return;
    const shell = input.current!.closest(".app-shell")!;
    const resize = new ResizeObserver(() => {
      const height = Math.min(600, Math.max(180, Math.ceil(shell.getBoundingClientRect().height)));
      void window.rivnote.dispatch({ type: "capture.resize", height }).catch(console.error);
    });
    resize.observe(shell);
    return () => resize.disconnect();
  }, []);
  function markManual(field: string) { setManual(current => new Set(current).add(field)); }
  async function save(keepOpen = false) {
    if (!text.trim() || busy || submitting.current) return;
    if (parseError) { setFailure(parseError); return; }
    if (isTask && !parsed?.title) {
      setFailure("Add a task title or keep a highlighted phrase as text.");
      return;
    }
    if (isTask && projectId && !project) {
      setShowOptions(true);
      setFailure("The original project is unavailable. Choose a destination to save this task.");
      return;
    }
    submitting.current = true;
    setBusy(true); setFailure(""); setSavedMessage("");
    try {
      const longNote = !isTask && first.length > 500;
      const saved = dispatch({ type: "item.save", item: {
        kind, title: longNote ? [...first].slice(0, 80).join("").trimEnd() + "…" : parsed?.title ?? first,
        body: longNote ? text.trim() : rest.join("\n"), space,
        task: kind === 'task' ? taskPropertiesSchema.parse({ ...parsed?.task, priority, projectId }) : undefined,
        tags: parsed?.tags, priority: kind === 'task' && priority < 4,
        scheduledAt: kind === 'task' && scheduled ? new Date(scheduled).toISOString() : null,
        recurrence: parsed?.recurrence ?? "none", linkedNoteId: null,
      } }, draft.token.current);
      // The save owns the old token until it commits. New input gets a separate draft immediately.
      draft.token.current = undefined;
      setText(""); setPriority(4); setScheduled(""); setProjectId(null);
      setShowSchedule(false); setManual(new Set()); setIgnored([]);
      if (!keepOpen || inline) setShowOptions(false);
      await saved;
      if (!input.current?.value) {
        if (native && !keepOpen) act({ type: "window", action: "hide" });
        else setSavedMessage(isTask ? "Task added" : "Note saved");
      }
    } catch {
      // Retain both entries if typing continued before the failed save returned.
      setText(current => current && current !== text ? text + "\n" + current : text);
      setPriority(basePriority); setScheduled(baseScheduled); setProjectId(baseProjectId);
      setShowSchedule(showSchedule); setShowOptions(showOptions); setManual(manual); setIgnored(ignored);
      input.current?.focus();
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!savedMessage) return;
    const timer = setTimeout(() => setSavedMessage(""), 2200);
    return () => clearTimeout(timer);
  }, [savedMessage]);
  function switchMode(next: Item["kind"]) {
    if (inline) setShowOptions(false);
    setKind(next);
    setFailure("");
    setSavedMessage("");
    input.current?.focus();
  }
  return <form className={native ? "capture" : "quick-add"} onSubmit={event => { event.preventDefault(); void save(); }}>
    <Textarea ref={input} className="capture-text" rows={1} dir="auto"
      aria-label={native ? "Capture text" : isTask ? "Quick add task" : "Quick add note"}
      placeholder={isTask ? inline?.today ? "What do you want to do today?" : "Add a task…" : "Jot down a thought…"}
      value={text} maxLength={200000}
      onChange={event => editText(event.target.value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault(); if (!event.repeat) void save(event.metaKey || event.ctrlKey);
        } else if ((event.metaKey || event.ctrlKey) && (event.key === "1" || event.key === "2" || event.code === "Digit1" || event.code === "Digit2")) {
          event.preventDefault(); if (!busy) switchMode(event.key === "1" || event.code === "Digit1" ? "task" : "note");
        }
      }} />
    {isTask && <RecognizedTokens tokens={parsed?.recognized ?? []} onKeep={token => { setFailure(""); setIgnored(current => [...current, token.toLowerCase()]); }} />}
    {(failure || draft.error) && <p role="alert" className="note-error">{failure || draft.error}</p>}
    {showOptions && <div id="capture-details" className="capture-details" inert={busy}>
      <div className="capture-options">
        {kind === 'task' && <>
          <Select value={String(priority)} disabled={busy} onValueChange={value => { markManual('priority'); setPriority(Number(value) as TaskProperties['priority']); }}>
            <SelectTrigger aria-label="Capture priority" size="xs"><SelectValue /></SelectTrigger>
            <SelectContent position="popper">{[1, 2, 3, 4].map(priority => <SelectItem key={priority} value={String(priority)}>P{priority}{priority === 4 ? ' · Normal' : ''}</SelectItem>)}</SelectContent>
          </Select>
          <Select value={projectId ?? 'none'} disabled={busy} onValueChange={value => { markManual('projectId'); setProjectId(value === 'none' ? null : value); }}>
            <SelectTrigger aria-label="Capture project" size="xs"><SelectValue /></SelectTrigger>
            <SelectContent position="popper"><SelectItem value="none">No project</SelectItem>{snapshot.workspace.projects.map(project => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}</SelectContent>
          </Select>
          <Button size="xs" variant="ghost" type="button" disabled={busy} className={showSchedule || scheduled ? 'active' : ''} aria-expanded={showSchedule} onClick={() => setShowSchedule(!showSchedule)}>
            <CalendarDays size="0.9375rem" /> Schedule
          </Button>
        </>}
        {kind === 'note' && <Select value={space} disabled={busy} onValueChange={value => setSpace(value as Item['space'])}>
          <SelectTrigger aria-label="Capture space" size="xs"><SelectValue /></SelectTrigger>
          <SelectContent position="popper"><SelectItem value="Inbox">Inbox</SelectItem><SelectItem value="Work">Work</SelectItem><SelectItem value="Personal">Personal</SelectItem></SelectContent>
        </Select>}
        {native && <Button size="xs" variant="ghost" type="button" className="capture-main" onClick={() => act({ type: "window", action: "main" })}>Open {snapshot.system.name}</Button>}
      </div>
      {showSchedule && kind === 'task' && <Label className="field schedule-field">
        Remind me at
        <DateTimePicker label="Capture schedule" value={scheduled} onChange={value => { markManual('scheduled'); setScheduled(value); }} />
      </Label>}
    </div>}
    <div className="capture-footer">
      <div className="capture-modes">
        <Button size="sm" variant="ghost" type="button" disabled={busy} aria-pressed={isTask} aria-keyshortcuts="Meta+1 Control+1" title={`Task (${modifier}1)`} onClick={() => switchMode("task")}>
          <CircleCheck /> Task
        </Button>
        <Button size="sm" variant="ghost" type="button" disabled={busy} aria-pressed={!isTask} aria-keyshortcuts="Meta+2 Control+2" title={`Note (${modifier}2)`} onClick={() => switchMode("note")}>
          <NotebookPen /> Note
        </Button>
      </div>
      {(native || !!text && isTask) && <Button size="icon-sm" variant="ghost" type="button" className={showOptions ? "active" : ""}
        aria-label="Capture options" title="Capture options" disabled={busy} aria-expanded={showOptions} aria-controls="capture-details" onClick={() => setShowOptions(!showOptions)}>
        <SlidersHorizontal />
      </Button>}
      {savedMessage ? <span className="capture-saved" role="status">{savedMessage}</span> :
        <span className="capture-hint" title={destination}>
          {inline && !isTask ? <span className="new-line-hint"><Shortcut value="Shift+Enter" /> New line</span> :
            when ? <><CalendarDays />{project && <bdi>{project.name} · </bdi>}{dateLabel}</> : <bdi>{destination}</bdi>}
        </span>}
      <Button size="sm" disabled={!text.trim() || busy} aria-label={isTask ? "Add task" : "Save note"}>
        {busy ? "Saving…" : isTask ? "Add task" : "Save note"} <CornerDownLeft />
      </Button>
    </div>
    {native && <div className="capture-shortcut">
      <span><Shortcut value="Shift+Enter" /> New line</span>
      <Button variant="ghost" size="xs" type="button" disabled={!text.trim() || busy} onClick={() => void save(true)} aria-keyshortcuts="Meta+Enter Control+Enter">
        <Shortcut value="CommandOrControl+Enter" /> Save and add another
      </Button>
    </div>}
  </form>;
}
