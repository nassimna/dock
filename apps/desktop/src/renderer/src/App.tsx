import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { floatingStyle, themeStyle } from "@/lib/theme";
import { Fragment, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  CalendarDays,
  BarChart3,
  Filter,
  GripHorizontal,
  Hash,
  LayoutGrid,
  List,
  Pencil,
  Trash2,
  Copy,
  Check,
  FileText,
  Flag,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Cloud,
  Ellipsis,
  SquarePen,
  FolderMinus,
  ListTodo,
  Maximize2,
  Minus,
  Minimize2,
  Moon,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings2,
  Star,
  Zap,
  Sun,
  X,
} from "lucide-react";
import {
  localDate,
  type Item,
  type Snapshot,
  type Project,
  type TaskProperties,
  type WindowRole,
} from "@rivnote/contracts";
import { Capture } from "./Capture";
import { ActionButton, Empty, Shortcut, TaskRow, todaySchedule, NotePreview } from "./components";
const Notes = lazy(() => import("./Notes").then(module => ({ default: module.Notes })));
import { Schedule } from "./Schedule";
import { Settings } from "./Settings";
import { SyncSettings } from "./SyncSettings";
import { TaskEditor } from "./TaskEditor";
import { compileFilter, taskComparator } from "./lib/tasks";
import { ProjectEditor, Filters, Templates, CommandMenu } from "./WorkspaceTools";
import { ProjectBoard, Progress, RecentlyDeleted } from "./TaskViews";
import { SharedProjectSettings } from "./SharedProjectSettings";
import { UpdateNotice } from "./Updates";
import { SyncConflicts } from "./SyncConflicts";
import { useRivnote, type Act } from "./state";
import brandMark from "../../../resources/brand.svg";

type View =
  "today" | "unassigned" | "all" | "starred" | "notes" | "schedule" | "done" | "settings" | "project" | "filters" | "filter" | "progress" | "trash";
const noChildren: readonly Item[] = [];
const navigation = [
  { id: "today", title: "Today", icon: Sun },
  { id: "notes", title: "Notes", icon: FileText },
  { id: "all", title: "All tasks", icon: ListTodo },
  { id: "schedule", title: "Upcoming", icon: CalendarDays },
  { id: "done", title: "Done", icon: CircleCheck },
] as const;
const moreViews = [
  { id: "starred", title: "Priority", icon: Flag },
  { id: "unassigned", title: "No project", icon: FolderMinus },
  { id: "filters", title: "Filters & labels", icon: Filter },
  { id: "progress", title: "Progress", icon: BarChart3 },
] as const;
const views = [...navigation, ...moreViews];
const role = (new URLSearchParams(location.search).get("window") ??
  "main") as WindowRole;
/** Today shows tasks scheduled or due by a deadline on or before today. */
const dueBy = (item: Item, day: string) =>
  [item.scheduledAt, item.task.deadline].some(value => value && localDate(new Date(value)) <= day);
const editableTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement && !!target.closest("input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu'], [role='listbox'], .task-panel");

function Chrome({
  snapshot,
  act,
}: {
  snapshot: Snapshot;
  act: Act;
}) {
  const pinned = (role === "mini" ? snapshot.settings.miniPinned : snapshot.settings.capturePinned) && snapshot.system.topmostSupported;
  const pinTarget = role === "mini" ? "sticky window" : "quick capture";
  return (
    <header className="chrome">
      <div className="chrome-brand">
        {role === "capture" ? <Zap size="1rem" /> : <img className="brand-mark" src={brandMark} alt="" />}
        <strong>{role === "capture" ? "Quick capture" : role === "mini" ? "Sticky window" : snapshot.system.name}</strong>
        {role === "capture" && <Shortcut value={snapshot.settings.shortcut} />}
      </div>
      <div className="chrome-tools">
        {role === "main" && <UpdateNotice update={snapshot.update} version={snapshot.system.version} act={act} />}
        {role !== "capture" && <ActionButton
          aria-label={`Switch to ${snapshot.settings.theme === "dark" ? "light" : "dark"} mode`}
          onClick={() =>
            act({
              type: "settings.save",
              settings: {
                ...snapshot.settings,
                theme: snapshot.settings.theme === "dark" ? "light" : "dark",
              },
            })
          }
        >
          {snapshot.settings.theme === "dark" ? (
            <Sun size="1.0625rem" />
          ) : (
            <Moon size="1.0625rem" />
          )}
        </ActionButton>}
        {role === "main" && (
          <>
            <ActionButton className={`${snapshot.system.miniOpen ? "active" : ""}`}
              aria-label="Show floating tasks icon"
              onClick={() => act({ type: "window", action: "floating" })}
            >
              <Pin size="1.0625rem" />
            </ActionButton>
            <Button variant="outline" size="sm" className="chrome-capture" aria-label="Quick capture"
              onClick={() => act({ type: "window", action: "capture" })}>
              <Zap /><span>Quick capture</span><Shortcut value={snapshot.settings.shortcut} />
            </Button>
          </>
        )}
        {(role === "capture" || role === "mini") &&
          <ActionButton
            className={pinned ? "active" : ""}
            aria-label={!snapshot.system.topmostSupported ? "Pinning is unavailable on this desktop" : `${pinned ? "Unpin" : "Pin"} ${pinTarget}`}
            aria-pressed={pinned}
            disabled={!snapshot.system.topmostSupported}
            onClick={() => act({
              type: "settings.save",
              settings: { ...snapshot.settings, [role === "mini" ? "miniPinned" : "capturePinned"]: !pinned },
            })}
          >
            {pinned ? <Pin size="1.0625rem" /> : <PinOff size="1.0625rem" />}
          </ActionButton>
        }
        {role === "capture" &&
          <ActionButton aria-label="Dismiss quick capture" onClick={() => act({ type: "window", action: "hide" })}>
            <X size="1rem" />
          </ActionButton>
        }
        {snapshot.system.platform !== "darwin" && role !== "capture" && (
          <div className="window-controls">
            <ActionButton
              aria-label="Minimize window"
              onClick={() => act({ type: "window", action: "minimize" })}
            >
              <Minus size="0.9375rem" />
            </ActionButton>
            {role === "main" && (
              <ActionButton
                aria-label="Maximize window"
                onClick={() => act({ type: "window", action: "maximize" })}
              >
                <Maximize2 size="0.8125rem" />
              </ActionButton>
            )}
            <Button variant="ghost"
              className="icon-button close-control"
              aria-label="Close window"
              onClick={() => act({ type: "window", action: "close" })}
            >
              <X size="1rem" />
            </Button>
          </div>
        )}
      </div>
    </header>
  );
}

export function App() {
  const { snapshot, drafts, dispatch, act, error, clearError } = useRivnote();
  const captureDraft = drafts.find(draft => draft.kind === "capture");
  const taskDraft = drafts.find(draft => draft.kind === "task");
  const [restoredTask, setRestoredTask] = useState<typeof taskDraft>();
  const [accountPage, setAccountPage] = useState<"overview" | "verify" | null>(null);
  const [view, setView] = useState<View>("today");
  const [notesMounted, setNotesMounted] = useState(false);
  const [conflictsOpen, setConflictsOpen] = useState(false);
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);
  const [taskLimit, setTaskLimit] = useState(100);
  useEffect(() => { if (view === "notes") setNotesMounted(true); }, [view]);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [filterId, setFilterId] = useState<string | null>(null);
  const [projectEditor, setProjectEditor] = useState<Project | null | undefined>();
  const [projectLayouts, setProjectLayouts] = useState<Record<string, "list" | "board">>({});
  const layout = projectId ? projectLayouts[projectId] ?? "list" : "list";
  const [navigationReady, setNavigationReady] = useState(false);
  const lastTaskNavigation = useRef({ view: "today" as View, projectId: null as string | null, filterId: null as string | null, projectLayouts: {} as Record<string, "list" | "board"> });
  const [stickyFilter, setStickyFilter] = useState<"today" | "starred" | "all">(() => {
    const saved = localStorage.getItem("rivnote.sticky-filter");
    return saved === "today" || saved === "starred" ? saved : "all";
  });
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [bulkMode, setBulkMode] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [newTaskOptions, setNewTaskOptions] = useState<Partial<TaskProperties>>({});
  const [newScheduledAt, setNewScheduledAt] = useState<string | undefined>();
  const [bulkBusy, setBulkBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [creatingNote, setCreatingNote] = useState(false);
  useEffect(() => { setTaskLimit(100); }, [view, projectId, filterId]);
  const [editing, setEditing] = useState<Item | null | undefined>(undefined);
  const [continueAfterEdit, setContinueAfterEdit] = useState<(() => void) | null>(null);
  const editorDirty = useRef(false);
  const [feedback, setFeedback] = useState<{ token: string; action: "delete" | "complete"; count: number; title?: string } | null>(null);
  const [edited, setEdited] = useState<{ message: string; title: string; revert: () => Promise<unknown> } | null>(null);
  const latest = useRef(snapshot);
  latest.current = snapshot;
  const [undoing, setUndoing] = useState(false);
  const [completions, setCompletions] = useState<Record<string, { item: Item; phase: "saving" | "complete" }>>({});
  const displayItems = useMemo(() => (snapshot?.items ?? []).map(item => completions[item.id]?.item ?? item), [snapshot?.items, completions]);
  const projectTaskCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (role !== "main") return counts;
    for (const item of snapshot?.items ?? []) {
      if (item.kind === "task" && !item.done && item.task.projectId)
        counts.set(item.task.projectId, (counts.get(item.task.projectId) ?? 0) + 1);
    }
    return counts;
  }, [snapshot?.items]);
  const navigate = useCallback((destination: View, select?: () => void) => {
    const go = () => {
      setRestoredTask(undefined);
      setEditing(undefined);
      setView(destination);
      select?.();
    };
    if (editorDirty.current) setContinueAfterEdit(() => go);
    else go();
  }, []);
  const openProject = useCallback((id: string) => navigate("project", () => setProjectId(id)), [navigate]);
  const itemIndex = useMemo(() => {
    const byId = new Map(displayItems.map(item => [item.id, item]));
    const children = new Map<string, Item[]>();
    for (const item of displayItems) {
      if (!item.task.parentId) continue;
      const siblings = children.get(item.task.parentId) ?? [];
      siblings.push(item); children.set(item.task.parentId, siblings);
    }
    return { byId, children };
  }, [displayItems]);
  const completionTimers = useRef(new Map<string, number>());
  const [clock, setClock] = useState(Date.now());
  const today = localDate(new Date(clock));
  const formatting = role === "main" || role === "mini"
    ? new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions() : null;
  const timeZone = formatting?.timeZone ?? "";
  const locale = formatting ? JSON.stringify([formatting.locale, formatting.calendar, formatting.numberingSystem, formatting.hourCycle]) : "";
  const navigationCounts = useMemo<Partial<Record<View, number>>>(() => {
    if (role !== "main") return {};
    const counts = { today: 0, notes: 0, unassigned: 0, all: 0, starred: 0, done: 0 };
    for (const item of snapshot?.items ?? []) {
      if (item.kind === "note") { counts.notes++; continue; }
      if (item.done) { counts.done++; continue; }
      counts.all++;
      if (dueBy(item, today)) counts.today++;
      if (!item.task.projectId) counts.unassigned++;
      if (item.task.priority < 4) counts.starred++;
    }
    return counts;
  }, [snapshot?.items, today, timeZone]);
  const collation = role === "main" ? new Intl.Collator().resolvedOptions().locale : "";
  const projectNavigation = useMemo(() => {
    if (role !== "main" || !snapshot) return null;
    const children = new Map<string | null, Project[]>();
    for (const project of snapshot.workspace.projects) {
      const siblings = children.get(project.parentId) ?? [];
      siblings.push(project); children.set(project.parentId, siblings);
    }
    const tree = (parentId: string | null, depth = 0): React.ReactNode => (children.get(parentId) ?? []).sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.name.localeCompare(b.name)).map(project => <div key={project.id}>
      <ActionButton aria-label={`Project ${project.name}`} size="nav" className={`nav-button ${view === 'project' && projectId === project.id ? 'active' : ''}`} style={{ paddingLeft: `${0.5 + depth * 0.75}rem` }} onClick={() => openProject(project.id)}><Hash size="1rem" style={{ color: project.color }} /><span className="nav-label" dir="auto">{project.name}</span>{project.favorite && <Star size="0.6875rem" />}<small>{projectTaskCounts.get(project.id) || ''}</small></ActionButton>
      {tree(project.id, depth + 1)}
    </div>);
    return tree(null);
  }, [snapshot?.workspace.projects, projectTaskCounts, view, projectId, openProject, collation]);
  const main = useRef<HTMLElement>(null);
  const floatingDrag = useRef<{ x: number; y: number; startX: number; startY: number } | null>(null);
  const floatingDragged = useRef(false);
  useEffect(() => window.rivnote.onNavigate(destination => {
    if (role !== "main") return;
    navigate(destination);
    if (destination === "settings") main.current?.scrollTo({ top: 0 });
  }), []);
  useEffect(() => window.rivnote.onOpenTask(id => {
    const item = latest.current?.items.find(item => item.id === id);
    if (role === "main" && item) openEditor(item);
  }), [editing]);
  useEffect(() => {
    if (role === "mini") localStorage.setItem("rivnote.sticky-filter", stickyFilter);
  }, [stickyFilter]);
  useEffect(() => {
    if (!snapshot || navigationReady) return;
    if (taskDraft) {
      const original = taskDraft.itemId ? snapshot.items.find(item => item.id === taskDraft.itemId) : null;
      if (original !== undefined) {
        setRestoredTask(taskDraft);
        setEditing(original);
      }
    }
    if (role === "main" && snapshot.settings.rememberLastView) {
      try {
        const saved = JSON.parse(localStorage.getItem("rivnote.main-navigation") ?? "null");
        if (saved?.view === "inbox") saved.view = "all";
        const views: View[] = ["today", "unassigned", "all", "starred", "notes", "schedule", "done", "project", "filters", "filter", "progress", "trash"];
        if (saved && views.includes(saved.view) &&
            (saved.view !== "project" || snapshot.workspace.projects.some(project => project.id === saved.projectId)) &&
            (saved.view !== "filter" || snapshot.workspace.filters.some(filter => filter.id === saved.filterId))) {
          setView(saved.view);
          setProjectId(typeof saved.projectId === "string" ? saved.projectId : null);
          setFilterId(typeof saved.filterId === "string" ? saved.filterId : null);
          if (saved.projectLayouts && typeof saved.projectLayouts === "object") {
            setProjectLayouts(Object.fromEntries(snapshot.workspace.projects.filter(project => ["list", "board"].includes(saved.projectLayouts[project.id])).map(project => [project.id, saved.projectLayouts[project.id]])));
          }
        }
      } catch { localStorage.removeItem("rivnote.main-navigation"); }
    }
    const destination = taskDraft?.task ?? (captureDraft?.mode === "task" ? captureDraft : null);
    if (role === "main" && destination && !snapshot.settings.rememberLastView) {
      const scheduled = taskDraft?.scheduled ?? captureDraft?.scheduled;
      if (taskDraft?.itemId && snapshot.items.find(item => item.id === taskDraft.itemId)?.done) {
        setView("done");
      } else if (destination.projectId && snapshot.workspace.projects.some(project => project.id === destination.projectId)) {
        setProjectId(destination.projectId);
        setView("project");
      } else if (!scheduled || scheduled.slice(0, 10) > today) {
        setView(destination.priority === 1 ? "starred" : "all");
      }
    }
    const unfinished = drafts.find(draft => draft.kind === "note");
    if (role === "main" && unfinished && !taskDraft) {
      setView("notes");
      setOpenNoteId(unfinished.itemId);
    }
    setNavigationReady(true);
  }, [snapshot, navigationReady]);
  useEffect(() => {
    if (role !== "main" || !navigationReady || !snapshot) return;
    if (view !== "settings") lastTaskNavigation.current = { view, projectId, filterId, projectLayouts };
    if (!snapshot.settings.rememberLastView) localStorage.removeItem("rivnote.main-navigation");
    else localStorage.setItem("rivnote.main-navigation", JSON.stringify(lastTaskNavigation.current));
  }, [navigationReady, snapshot?.settings.rememberLastView, view, projectId, filterId, projectLayouts]);
  useEffect(() => {
    if ((!feedback && !edited) || undoing) return;
    const timer = window.setTimeout(() => { setFeedback(null); setEdited(null); }, 8000);
    return () => window.clearTimeout(timer);
  }, [edited, feedback, undoing]);
  useEffect(() => {
    if (feedback && snapshot?.undo?.token !== feedback.token) setFeedback(null);
  }, [snapshot?.undo?.token, feedback]);
  useEffect(() => window.rivnote.onBeforeUpdate(async () => {
    if (editing !== undefined || projectEditor !== undefined || templatesOpen)
      throw new Error("Finish or close your task draft before restarting Rivnote.");
  }), [editing, projectEditor, templatesOpen]);
  useEffect(() => () => {
    completionTimers.current.forEach(timer => window.clearTimeout(timer));
  }, []);
  useEffect(() => {
    main.current?.scrollTo({ top: 0 });
    setSelected([]); setBulkMode(false); setNewTaskOptions({});
  }, [view, projectId, filterId]);
  useEffect(() => {
    document.documentElement.dataset.theme = snapshot?.settings.theme ?? "dark";
    document.documentElement.dataset.uiPreset = snapshot?.settings.uiPreset ?? "ink";
    document.documentElement.dataset.density = snapshot?.settings.density ?? "compact";
    document.documentElement.dataset.window = role;
    document.documentElement.dataset.noteFont = snapshot?.settings.noteFont ?? "system";
    document.documentElement.style.setProperty("--note-font-size", `${(snapshot?.settings.noteSize ?? 16) / 16}rem`);
    if (snapshot) {
      for (const [property, value] of Object.entries(themeStyle(snapshot.settings))) {
        document.documentElement.style.setProperty(property, String(value));
      }
    }
  }, [snapshot?.settings.theme, snapshot?.settings.themeColors, snapshot?.settings.uiPreset, snapshot?.settings.colorPreset, snapshot?.settings.rounding, snapshot?.settings.density, snapshot?.settings.noteFont, snapshot?.settings.noteSize]);
  useEffect(() => {
    if (moreViews.some(entry => entry.id === view)) setMoreOpen(true);
  }, [view]);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        (event.key.toLowerCase() === "k" || event.code === "KeyK") &&
        role === "main" && !document.querySelector('[role="dialog"]')
      ) {
        event.preventDefault();
        setCommandsOpen(true);
      }
      if ((event.ctrlKey || event.metaKey) && (event.key.toLowerCase() === "n" || event.code === "KeyN") && role === "main" && !document.querySelector('[role="dialog"]')) {
        event.preventDefault();
        if (event.shiftKey) beginTask();
        else newNote();
        return;
      }
      if (event.key === "Escape" && editing === undefined) {
        if (role === "capture") act({ type: "window", action: "hide" });
        else if (role === "mini" || role === "floating") act({ type: "window", action: "floating" });
      }
      if (event.key === "Escape" || role !== "main" && role !== "mini" || editableTarget(event.target) || event.altKey) return;
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && (key === "z" || event.code === "KeyZ") && !event.shiftKey && (edited || feedback)) {
        event.preventDefault();
        void (edited ? revertEdit() : undoFeedback());
        return;
      }
      if (event.metaKey || event.ctrlKey) return;
      const taskButtons = [...document.querySelectorAll<HTMLButtonElement>(".task-row .task-open")];
      const current = taskButtons.findIndex(button => button.contains(document.activeElement));
      if (["j", "k", "arrowdown", "arrowup"].includes(key) && (current >= 0 || document.activeElement === document.body)) {
        event.preventDefault();
        taskButtons[Math.max(0, Math.min(taskButtons.length - 1, current + (key === "j" || key === "arrowdown" ? 1 : current < 0 ? taskButtons.length : -1)))]?.focus();
      } else if (key === "e" && current >= 0) {
        const item = latest.current?.items.find(item => item.id === taskButtons[current]!.closest<HTMLElement>(".task-row")?.dataset.taskId);
        if (item) { event.preventDefault(); void toggleTask(item); }
      } else if (key === "q" && role === "main") {
        event.preventDefault();
        beginTask();
      } else if (key === "/" && role === "main") {
        event.preventDefault();
        setCommandsOpen(true);
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  });

  const remove = useCallback(async (item: Item) => {
    try {
      const result = await dispatch({ type: "item.delete", id: item.id });
      if (item.kind === "task") {
        setEditing(current => current?.id === item.id ? undefined : current);
        setRestoredTask(current => current?.itemId === item.id ? undefined : current);
      }
      if (result.undo) { setEdited(null); setFeedback({ ...result.undo, title: item.title }); }
    } catch {
      /* The shared error banner reports the failure. */
    }
  }, [dispatch]);
  const clearCompletion = useCallback((id: string) => {
    window.clearTimeout(completionTimers.current.get(id));
    completionTimers.current.delete(id);
    setCompletions(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);
  const toggleTask = useCallback(async (item: Item) => {
    if (completions[item.id]) return;
    setCompletions(current => ({ ...current, [item.id]: { item, phase: "saving" } }));
    try {
      const result = await dispatch({ type: item.done ? "item.toggle" : "item.complete", id: item.id });
      if (item.done) {
        clearCompletion(item.id);
        setFeedback(null);
      } else {
        setCompletions(current => ({ ...current, [item.id]: { item, phase: "complete" } }));
        if (result.undo) { setEdited(null); setFeedback({ ...result.undo, title: item.title }); }
        completionTimers.current.set(item.id, window.setTimeout(() => clearCompletion(item.id), window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 480));
      }
    } catch {
      clearCompletion(item.id);
    }
  }, [completions, dispatch, clearCompletion]);
  const quickEdit = useCallback(async (item: Item, changes: Partial<Item>, message: string) => {
    try {
      const result = await dispatch({ type: "item.save", item: { ...item, ...changes, expectedRevision: item.revision } });
      const revision = result.items.find(saved => saved.id === item.id)?.revision;
      setFeedback(null);
      setEdited({ message, title: item.title, revert: () => dispatch({ type: "item.save", item: { ...item, expectedRevision: revision } }) });
    } catch {
      /* The shared error banner reports the failure. */
    }
  }, [dispatch]);
  async function revertEdit() {
    if (!edited || undoing) return;
    setUndoing(true);
    try { await edited.revert(); setEdited(null); }
    catch { /* The shared error banner reports the failure. */ }
    finally { setUndoing(false); }
  }
  async function undoFeedback() {
    if (!feedback || undoing) return;
    setUndoing(true);
    try {
      await dispatch({ type: "item.undo", token: feedback.token });
      completionTimers.current.forEach(timer => window.clearTimeout(timer));
      completionTimers.current.clear();
      setCompletions({});
      setFeedback(current => current === feedback ? null : current);
    } catch {
      /* The shared error banner reports the failure; Undo remains available. */
    } finally {
      setUndoing(false);
    }
  }
  const openEditor = useCallback((next: Item | null) => {
    const show = () => { setRestoredTask(undefined); setEditing(next); };
    if (editing !== undefined && editorDirty.current && next?.id !== editing?.id) setContinueAfterEdit(() => show);
    else if (editing === undefined || editing?.id !== next?.id) show();
  }, [editing]);
  if (!snapshot)
    return role === "floating" ? null : (
      <div className="startup">
        <img className="brand-mark brand-mark-large" src={brandMark} alt="" />
        <h1>Rivnote</h1>
        <p role="status">{error || "Opening your local workspace…"}</p>
        {error && (
          <Button variant="outline"

            onClick={() => window.location.reload()}
          >
            Try again
          </Button>
        )}
      </div>
    );
  if (role === "floating") {
    const count = snapshot.items.filter(item => item.kind === "task" && !item.done).length;
    const style = snapshot.settings.floating;
    function pointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
      floatingDragged.current = false;
      if (event.button !== 0) return;
      floatingDrag.current = { x: event.screenX - window.screenX, y: event.screenY - window.screenY, startX: event.screenX, startY: event.screenY };
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    function pointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
      const drag = floatingDrag.current;
      if (!drag) return;
      if (Math.hypot(event.screenX - drag.startX, event.screenY - drag.startY) > 4) floatingDragged.current = true;
      if (floatingDragged.current && !style.locked) window.rivnote.moveFloating(event.screenX - drag.x, event.screenY - drag.y);
    }
    function moveKey(event: ReactKeyboardEvent<HTMLButtonElement>) {
      const offsets: Record<string, [number, number]> = { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] };
      const offset = offsets[event.key];
      if (!offset || style.locked) return;
      event.preventDefault();
      window.rivnote.moveFloating(window.screenX + offset[0], window.screenY + offset[1]);
    }
    const moveHandlers = { onPointerDown: pointerDown, onPointerMove: pointerMove,
      onLostPointerCapture: () => { floatingDrag.current = null; }, onPointerCancel: () => { floatingDragged.current = false; }, onKeyDown: moveKey };
    return <div className="floating-launcher" style={floatingStyle(style)}>
      {style.showHandle && <Button className="floating-handle" aria-label="Move floating icon" disabled={style.locked}
        title="Drag to move · Arrow keys when focused" {...moveHandlers}><GripHorizontal size={18} /></Button>}
      <Button autoFocus className="floating-button" aria-label={`${snapshot.system.miniOpen ? 'Hide' : 'Show'} tasks (${count} active)`}
        aria-expanded={snapshot.system.miniOpen} {...moveHandlers}
        title={style.locked ? "Click to toggle tasks · Position locked · Right-click to customize" : "Click to toggle tasks · Drag to move · Right-click to customize"}
        onClick={() => {
          if (floatingDragged.current) { floatingDragged.current = false; return; }
          act({ type: "window", action: snapshot.system.miniOpen ? "floating" : "mini" });
        }}>
        <span className="floating-brand" aria-hidden="true" />
        {style.showCount && <span className="floating-count" aria-hidden="true">{count > 99 ? '99+' : count}</span>}
      </Button>
    </div>;
  }
  const project = snapshot.workspace.projects.find(project => project.id === projectId);
  const compare = taskComparator(today);
  const savedFilter = snapshot.workspace.filters.find(filter => filter.id === filterId);
  let filterPredicate = (_item: Item) => true, filterFailure = '';
  if (view === 'filter' && savedFilter) {
    try { filterPredicate = compileFilter(savedFilter.query, snapshot.workspace, new Date(clock)); }
    catch (error) { filterFailure = error instanceof Error ? error.message : 'Invalid filter.'; filterPredicate = () => false; }
  }
  const tasks = displayItems.filter(item => item.kind === "task");
  const recentNotes = view === "today" ? snapshot.items.filter(item => item.kind === "note")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 3) : [];
  const completedToday = view === "today" ? snapshot.items.filter(item =>
    item.kind === "task" && item.done && item.completedAt && localDate(new Date(item.completedAt)) === today).length : 0;
  const dayTotal = completedToday + (navigationCounts.today ?? 0);
  const taskList = ["today", "all", "unassigned", "starred", "project", "filter"].includes(view);
  const stickyTasks = (role === "mini" ? tasks : []).filter(item => !item.done &&
    (stickyFilter === "today" ? dueBy(item, today) :
      stickyFilter === "starred" ? item.task.priority < 4 : true)).sort(compare);
  const visible = tasks
    .filter((item) => {
      if (view === "done") return item.done;
      if (view === "filter") return filterPredicate(item);
      if (item.done) return false;
      if (view === "today") return dueBy(item, today);
      if (view === "unassigned") return !item.task.projectId;
      if (view === "starred") return item.task.priority < 4;
      if (view === "project") return item.task.projectId === projectId && !item.task.parentId;
      return true;
    })
    .sort(
      (a, b) => view === "done"
        ? (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt)
        : view === "project" ? a.task.order - b.task.order || compare(a, b)
        : compare(a, b),
    );
  const overdue = visible.filter(item => !item.done &&
    [item.scheduledAt, item.task.deadline].some(value => value && localDate(new Date(value)) < today));
  const overdueIds = new Set(overdue.map(item => item.id));
  const remaining = visible.filter(item => !overdueIds.has(item.id));
  const defaults = {
    space: "Inbox" as const,
    scheduledAt: view === "today" ? todaySchedule() : null,
    priority: view === "starred",
    task: { projectId: view === "project" ? projectId : null, ...newTaskOptions },
  };
  function newNote() {
    navigate("notes", () => setCreatingNote(true));
  }
  function openNote(id: string) {
    navigate("notes", () => setOpenNoteId(id));
  }
  const title =
    view === "settings"
      ? "Preferences"
      : view === "project" ? project?.name ?? 'Project'
      : view === "filter" ? savedFilter?.name ?? 'Saved filter'
      : view === "trash" ? 'Recently deleted'
      : views.find((item) => item.id === view)?.title ?? 'Rivnote';
  function setLayout(next: "list" | "board") {
    if (projectId) setProjectLayouts(current => ({ ...current, [projectId]: next }));
  }
  function openFilter(id: string) { navigate("filter", () => setFilterId(id)); }
  function beginTask(sectionId: string | null = null, scheduledAt?: string) { setNewTaskOptions({ sectionId }); setNewScheduledAt(scheduledAt); openEditor(null); }
  async function bulk(action: 'complete' | 'delete' | 'update', patch?: { task?: Partial<TaskProperties>; scheduledAt?: string | null; space?: Item['space'] }) {
    setBulkBusy(true);
    try {
      const result = await dispatch({ type: 'item.bulk', ids: selected, action, patch, expectedRevisions: Object.fromEntries(snapshot!.items.filter(item => selected.includes(item.id)).map(item => [item.id, item.revision])) });
      if (action !== 'update' && result.undo) setFeedback(result.undo);
      setSelected([]);
    }
    catch { /* The shared error banner reports the failure. */ }
    finally { setBulkBusy(false); }
  }
  /** `tree` lists open subtasks under their parents; `nested` marks those subtask rows. */
  const rows = (items: Item[], tree = false, nested = false): React.ReactNode =>
    items.map((item) => <Fragment key={item.id}>
      <TaskRow
        item={item}
        snapshot={snapshot}
        note={itemIndex.byId.get(item.linkedNoteId ?? "")}
        parent={nested ? undefined : itemIndex.byId.get(item.task.parentId ?? "")}
        children={itemIndex.children.get(item.id) ?? noChildren}
        clock={clock}
        locale={locale}
        timeZone={timeZone}
        listView={role === "main" && (view === "today" || view === "project") ? view : undefined}
        active={editing?.id === item.id}
        onChange={quickEdit}
        nested={nested}
        onOpen={openEditor}
        onDelete={remove}
        onToggle={toggleTask}
        completion={completions[item.id]?.phase}
        selected={bulkMode ? selected.includes(item.id) : undefined}
        onSelect={bulkMode ? () => setSelected(current => current.includes(item.id) ? current.filter(id => id !== item.id) : [...current, item.id]) : undefined}
      />
      {tree && rows((itemIndex.children.get(item.id) ?? []).filter(child => !child.done)
        .sort((a, b) => a.task.order - b.task.order || compare(a, b)), true, true)}
    </Fragment>);

  function navButton({ id, title, icon: Icon }: typeof views[number]) {
    const count = navigationCounts[id] ?? 0;
    return <Button variant="ghost" aria-label={title} size="nav" key={id} className={`nav-button ${view === id ? "active" : ""}`}
      aria-current={view === id ? "page" : undefined} onClick={() => navigate(id)}>
      <Icon /><span className="nav-label">{title}</span>
      {id !== "done" && count > 0 && <Badge variant="secondary" className="nav-count">{count}</Badge>}
    </Button>;
  }

  const editor = editing !== undefined && (
    <TaskEditor
      key={editing?.id ?? "new"}
      item={editing}
      panel={role === "main"}
      defaults={{ ...defaults, scheduledAt: newScheduledAt ?? defaults.scheduledAt }}
      restored={restoredTask?.itemId === (editing?.id ?? null) ? restoredTask : undefined}
      onOpen={openEditor}
      snapshot={snapshot}
      dispatch={dispatch}
      onDirty={dirty => { editorDirty.current = dirty; }}
      switching={!!continueAfterEdit}
      onKeep={() => setContinueAfterEdit(null)}
      onClose={() => {
        editorDirty.current = false;
        setRestoredTask(undefined);
        setEditing(undefined);
        continueAfterEdit?.();
        setContinueAfterEdit(null);
      }}
      onDelete={(item) => void remove(item)}
    />
  );
  return (
    <div
      className={`app-shell parity ${role} ${snapshot.system.platform === "darwin" ? "mac" : ""}`}
      inert={snapshot.update.status === "installing"}
    >
      <Chrome snapshot={snapshot} act={act} />
      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <ActionButton
            aria-label="Dismiss error"
            onClick={clearError}
          >
            <X size="0.9375rem" />
          </ActionButton>
        </div>
      )}
      {role === "capture" ? (
        <Capture restored={captureDraft} snapshot={snapshot} dispatch={dispatch} act={act} />
      ) : role === "mini" ? (
        <>
          <div className="mini-body">
            <div className="main-heading">
              <div>
                <h1>Keep it in view</h1>
                <p>
                  {snapshot.system.platform === "darwin" && "All desktops · "}
                  {snapshot.system.topmostSupported
                    ? snapshot.settings.miniPinned ? "Always on top" : "Unpinned"
                    : "Always-on-top unavailable on Wayland"}
                </p>
              </div>
              <div className="heading-tools">
              <UpdateNotice update={snapshot.update} version={snapshot.system.version} act={act} />
              <ActionButton aria-label="Collapse to floating icon" onClick={() => act({ type: "window", action: "floating" })}>
                <Minimize2 size="1rem" />
              </ActionButton>
              <ActionButton
                aria-label="Open main app"
                onClick={() => act({ type: "window", action: "main" })}
              >
                <Maximize2 size="1rem" />
              </ActionButton>
              </div>
            </div>
            <div className="sticky-toolbar">
              <Select value={stickyFilter} onValueChange={value => setStickyFilter(value as "today" | "starred" | "all")}>
                <SelectTrigger size="xs" aria-label="Sticky task filter"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="all">All tasks</SelectItem><SelectItem value="today">Today</SelectItem><SelectItem value="starred">Priority</SelectItem></SelectContent>
              </Select>
              <Button size="xs" variant="ghost" onClick={() => act({ type: "window", action: "main", view: stickyFilter })}>View all ({stickyTasks.length})</Button>
            </div>
            {stickyTasks.length ? (
              rows(stickyTasks.slice(0, 6))
            ) : (
              <Empty title="Nothing to lose track of">
                {stickyFilter === "all" ? "Capture something to keep it nearby." : "Choose All tasks to see other work."}
              </Empty>
            )}
          </div>
          <Button variant="ghost"
            className="inline-add mini-add"
            onClick={() => act({ type: "window", action: "capture" })}
          >
            <Plus size="1.0625rem" /> Quick capture
          </Button>
        </>
      ) : (
        <>
          <div className={`workspace ${editing !== undefined ? "with-panel" : ""}`}>
          <aside className="sidebar">
            <div className="sidebar-sections">
            <Button size="nav" variant="ghost" className="nav-button sidebar-search" aria-label="Search tasks and notes" onClick={() => setCommandsOpen(true)}>
              <Search /><span>Search</span><Shortcut value="CommandOrControl+K" />
            </Button>
            <nav className="navigation" aria-label="App navigation">
              {navigation.map(navButton)}
              <Button variant="ghost" size="nav" className="nav-button" aria-expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}>
                <Ellipsis /><span className="nav-label">More</span>{moreOpen ? <ChevronDown /> : <ChevronRight />}
              </Button>
              {moreOpen && moreViews.map(navButton)}
            </nav>
            <div className="sidebar-project-heading"><div className="sidebar-label">Projects</div>{snapshot.workspace.projects.length > 0 && <ActionButton aria-label="New project" size="icon-xs" onClick={() => setProjectEditor(null)}><Plus size="0.875rem" /></ActionButton>}</div>
            <nav className="project-navigation" aria-label="Projects">
              {snapshot.workspace.projects.length ? projectNavigation :
                <Button size="nav" variant="ghost" className="nav-button add-project" onClick={() => setProjectEditor(null)}><Plus /> Add a project</Button>}
            </nav>
            {snapshot.workspace.filters.some(filter => filter.favorite) && <><div className="sidebar-label">Favorite filters</div><nav aria-label="Favorite filters">{snapshot.workspace.filters.filter(filter => filter.favorite).map(filter => <ActionButton key={filter.id} aria-label={`Filter ${filter.name}`} size="nav" className={`nav-button ${view === 'filter' && filterId === filter.id ? 'active' : ''}`} onClick={() => openFilter(filter.id)}><Filter size="0.9375rem" /><span className="nav-label" dir="auto">{filter.name}</span></ActionButton>)}</nav></>}
            </div>
            <div className="sidebar-bottom">
              <ActionButton aria-label="Recently deleted" size="nav" className={`nav-button ${view === 'trash' ? 'active' : ''}`} onClick={() => navigate("trash")}><Trash2 size="1rem" /><span className="nav-label">Recently deleted</span></ActionButton>
              <ActionButton aria-label="Preferences" size="nav" className={`nav-button ${view === "settings" ? "active" : ""}`}
                aria-current={view === "settings" ? "page" : undefined}
                onClick={() => navigate("settings")}>
                <Settings2 size="1rem" /><span className="nav-label">Preferences</span>
              </ActionButton>
              <Button variant="ghost" size="nav" className="nav-button sync-status"
                title={!snapshot.sync.accountDeleted && snapshot.sync.pending ? `${snapshot.sync.pending} ${snapshot.sync.pending === 1 ? "change" : "changes"} waiting to sync` : undefined}
                onClick={() => snapshot.sync.conflicts && snapshot.sync.phase !== "expired" ? setConflictsOpen(true) : setAccountPage("overview")}>
                <Cloud /><span>{snapshot.sync.phase === "expired" ? "Sign in again" : snapshot.sync.conflicts ? "Review conflicts" : snapshot.sync.accountDeleted ? "Local library" : !snapshot.sync.connected ? "Sign in to sync" :
                  snapshot.sync.phase === "synced" ? "Synced" : snapshot.sync.phase === "syncing" ? "Syncing…" :
                  snapshot.sync.phase === "offline" ? "Offline" : snapshot.sync.phase === "error" ? "Sync needs attention" : "Sync pending"}</span>
                {snapshot.sync.phase === "expired" && snapshot.sync.pending > 0 && <Badge variant="secondary" aria-hidden="true" className="nav-count">{snapshot.sync.pending}</Badge>}
              </Button>
            </div>
          </aside>
          <main ref={main} className={`main ${view === "notes" ? "main-notes" : taskList || view === "done" ? "main-list" : ""}`}>
            {view !== "notes" && <div className="main-heading">
              <div>
                <h1 dir="auto">{title}</h1>
                {view === "today" && <p>{new Date(clock).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</p>}
              </div>
              {view === "today" && <svg className="river" viewBox="0 0 296 86" fill="none" aria-hidden="true">
                <defs>
                  <linearGradient id="sunrise" x2="0" y2="1">
                    <stop stopColor="#ffb066" /><stop offset="1" stopColor="#ff8680" />
                  </linearGradient>
                  <path id="pine" d="m0 0-4 10h2l-4 8h3l-5 9h7v4h2v-4h7l-5-9h3l-4-8h2Z" />
                </defs>
                <circle cx="171" cy="35" r="23" fill="url(#sunrise)" />
                <path d="M16 58Q44 44 67 47T111 41L132 33Q139 30 156 40L180 50 210 39 232 46 277 57Z" fill="var(--background)" />
                <path d="M16 58Q44 44 67 47T111 41L132 33Q139 30 156 40L180 50 210 39 232 46 277 57Z" fill="currentColor" opacity=".19" />
                <path d="M4 60C42 58 52 40 75 40S120 58 156 57C190 56 215 26 231 30S254 48 293 53L293 61Z" fill="var(--background)" />
                <path d="M4 60C42 58 52 40 75 40S120 58 156 57C190 56 215 26 231 30S254 48 293 53L293 61Z" fill="currentColor" opacity=".39" />
                <path d="M2 61Q29 61 56 52T107 52Q123 60 152 60C104 65 171 66 177 71Q180 75 107 84C157 71 78 68 83 65Z" fill="currentColor" opacity=".65" />
                <path d="M296 60C276 59 268 47 242 46C209 45 203 58 164 60C131 66 230 61 210 73Q204 77 155 86C189 77 260 75 259 68Q258 65 229 63Z" fill="currentColor" opacity=".8" />
                <g fill="currentColor">
                  <use href="#pine" transform="translate(52 32) scale(.7)" /><use href="#pine" transform="translate(61 23) scale(.92)" />
                  <use href="#pine" transform="translate(72 34) scale(.57)" /><use href="#pine" transform="translate(239 28) scale(.74)" />
                  <use href="#pine" transform="translate(251 13) scale(1.2)" /><use href="#pine" transform="translate(264 30) scale(.81)" />
                </g>
                <path d="M97 12q5 0 8 5 2-6 8-7m-29 11q4-1 6 3 2-4 5-5m18 7q3-1 5 2 1-3 4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
              </svg>}
            </div>}
            {view === 'project' && project && <div className="project-toolbar"><div className="view-switch"><Button size="xs" variant={layout === 'list' ? 'secondary' : 'ghost'} onClick={() => setLayout('list')}><List size="0.8125rem" />List</Button><Button size="xs" variant={layout === 'board' ? 'secondary' : 'ghost'} onClick={() => setLayout('board')}><LayoutGrid size="0.8125rem" />Board</Button></div><Button size="xs" variant="ghost" disabled={snapshot.syncFeatures.projects.some(shared => shared.id === project.id && shared.ownerEmail !== snapshot.sync.email)} onClick={() => setProjectEditor(project)}><Pencil size="0.8125rem" />Edit project</Button><Button size="xs" variant="ghost" onClick={() => setTemplatesOpen(true)}><Copy size="0.8125rem" />Templates</Button><SharedProjectSettings project={project} snapshot={snapshot} dispatch={dispatch} onAccount={() => setAccountPage(snapshot.sync.connected ? "verify" : "overview")} /></div>}
            {view === 'filter' && savedFilter && <p className="filter-description">{savedFilter.query}</p>}
            {filterFailure && <p role="alert" className="note-error">{filterFailure}</p>}
            <div hidden={!taskList}>
              <Capture restored={captureDraft} snapshot={snapshot} act={act} dispatch={dispatch}
                inline={{ today: view === "today", priority: view === "starred", projectId: view === "project" ? projectId : null }} />
            </div>
            <div className="notes-view" hidden={view !== "notes"}>
              {(view === "notes" || notesMounted) && <Suspense fallback={<p role="status">Opening notes…</p>}><Notes
                active={view === "notes"}
                recovered={drafts}
                snapshot={snapshot}
                creating={creatingNote}
                onCreated={() => setCreatingNote(false)}
                dispatch={dispatch}
                onTask={openEditor}
                onDelete={(item) => void remove(item)}
                openNoteId={openNoteId}
                onNoteOpened={() => setOpenNoteId(null)}
              /></Suspense>}
            </div>
            {view === "schedule" ? (
              <Schedule items={displayItems} renderTasks={rows} snapshot={snapshot} dispatch={dispatch} onOpen={openEditor} onAdd={scheduledAt => beginTask(null, scheduledAt)} />
            ) : view === 'filters' ? (
              <Filters snapshot={snapshot} dispatch={dispatch} renderTasks={rows} onFilter={openFilter} />
            ) : view === 'progress' ? (
              <Progress snapshot={snapshot} dispatch={dispatch} renderTasks={rows} />
            ) : view === 'trash' ? (
              <RecentlyDeleted snapshot={snapshot} dispatch={dispatch} />
            ) : view === "settings" ? (
              <Settings snapshot={snapshot} dispatch={dispatch} act={act} onAccount={() => setAccountPage("overview")} />
            ) : (
              view !== "notes" && (
                <>
                  <div className="list-toolbar">
                    {view === "today" && <h2>Tasks</h2>}
                    {view === "today" && dayTotal > 0 ?
                      <Button size="xs" variant="ghost" className="day-progress" onClick={() => navigate("progress")}>
                        <svg viewBox="0 0 20 20" aria-hidden="true">
                          <circle cx="10" cy="10" r="8" />
                          <circle cx="10" cy="10" r="8" pathLength="1" strokeDasharray={`${completedToday / dayTotal} 1`} />
                        </svg>
                        {completedToday} of {dayTotal} done
                      </Button> : view !== "today" && <span className="muted">{visible.length} {visible.length === 1 ? "task" : "tasks"}</span>}
                    <div className="heading-tools">
                      {bulkMode ? <>
                        <Button variant="ghost" size="xs" onClick={() => setSelected(visible.map(item => item.id))}>Select all</Button>
                        <Button variant="secondary" size="xs" onClick={() => { setBulkMode(false); setSelected([]); }}>Done selecting</Button>
                      </> : <>
                        {taskList && <Button variant="ghost" size="sm" aria-label="New task" title="New task with details" onClick={() => beginTask()}><Plus /> <span>New task</span></Button>}
                        {!(view === "project" && layout === "board") && <Popover open={toolsOpen} onOpenChange={setToolsOpen}>
                          <PopoverTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Task list options"><Ellipsis /></Button></PopoverTrigger>
                          <PopoverContent className="task-actions-menu" align="end">
                            <Button variant="ghost" size="sm" className="task-menu-action" disabled={!visible.length} onClick={() => { setBulkMode(true); setToolsOpen(false); }}><ListTodo /> Select tasks</Button>
                            {view !== "project" && <Button variant="ghost" size="sm" className="task-menu-action" onClick={() => { setTemplatesOpen(true); setToolsOpen(false); }}><Copy /> Templates</Button>}
                          </PopoverContent>
                        </Popover>}
                      </>}
                    </div>
                  </div>
                  {!!selected.length && <div className="bulk-actions" aria-label="Bulk actions"><strong>{selected.length} selected</strong><Button size="xs" variant="outline" disabled={bulkBusy} onClick={() => void bulk('complete')}>Complete</Button><Select value="priority" onValueChange={value => void bulk('update', { task: { priority: Number(value) as TaskProperties['priority'] } })}><SelectTrigger size="xs" aria-label="Bulk priority" disabled={bulkBusy}><SelectValue /></SelectTrigger><SelectContent><SelectItem value="priority" disabled>Priority</SelectItem>{[1,2,3,4].map(priority => <SelectItem key={priority} value={String(priority)}>P{priority}</SelectItem>)}</SelectContent></Select><Select value="project" onValueChange={value => void bulk('update', { task: { projectId: value === 'none' ? null : value, sectionId: null } })}><SelectTrigger size="xs" aria-label="Bulk project" disabled={bulkBusy}><SelectValue /></SelectTrigger><SelectContent><SelectItem value="project" disabled>Move to project</SelectItem><SelectItem value="none">No project</SelectItem>{snapshot.workspace.projects.map(project => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}</SelectContent></Select><Button size="xs" variant="outline" disabled={bulkBusy} onClick={() => void bulk('update', { scheduledAt: todaySchedule() })}>Today</Button><Button size="xs" variant="ghost" className="danger" disabled={bulkBusy} onClick={() => void bulk('delete')}>Delete</Button></div>}
                  {view === 'project' && project && layout === 'board' ?
                    <ProjectBoard project={project} items={visible} snapshot={snapshot} dispatch={dispatch} onOpen={openEditor} onAdd={beginTask} onToggle={item => void toggleTask(item)} /> :
                    view === 'project' && project && (project.sections.length > 0 || visible.length > 0) ?
                      <div className="project-list">
                        {[{ id: null, name: 'No section' }, ...project.sections].map(section =>
                          <section key={section.id ?? 'none'}>
                            {project.sections.length > 0 && <div className="group-label"><span>{section.name}</span><span>{visible.filter(item => item.task.sectionId === section.id).length}</span><ActionButton aria-label={`Add task in ${section.name}`} size="icon-xs" onClick={() => beginTask(section.id)}><Plus size="0.875rem" /></ActionButton></div>}
                            {rows(visible.slice(0, taskLimit).filter(item => item.task.sectionId === section.id), true)}
                          </section>)}
                      </div> : <>
                  {!!overdue.length && (
                    <>
                      <div className="group-label overdue">
                        <span>Overdue</span>
                        <span>{overdue.length}</span>
                      </div>
                      {rows(overdue.slice(0, taskLimit))}
                    </>
                  )}
                  {!!remaining.length && <>
                    {!!overdue.length && <div className="group-label">{view === "today" ? "For today" : "Other tasks"}</div>}
                    {rows(remaining.slice(0, Math.max(0, taskLimit - overdue.length)))}
                  </>}
                  {!visible.length && <div className="quiet-empty">
                    <CircleCheck />
                    <div><strong>{view === "today" ? completedToday ? "All done for today" : "A clear start to your day" :
                      view === "done" ? "No completed tasks yet" : "No tasks here yet"}</strong>
                    <p>{view === "done" ? "Check off a task to see it here." : view === "today" ? "Tasks scheduled for today and overdue tasks appear here." : "Add a task above or change your view."}</p></div>
                  </div>}
                  </>}
                  {!(view === 'project' && layout === 'board') && visible.length > taskLimit &&
                    <Button variant="outline" onClick={() => setTaskLimit(current => current + 100)}>Show more tasks · {taskLimit} of {visible.length}</Button>}
                  {view === "today" && <section className="recent-notes" aria-label="Recent notes">
                    <div className="list-toolbar">
                      <h2>Recent notes</h2>
                      <div className="heading-tools">
                        {recentNotes.length > 0 && <Button variant="ghost" size="sm" onClick={() => navigate("notes")}>All notes <ChevronRight /></Button>}
                        <ActionButton size="icon-sm" aria-label="New note" onClick={newNote}><SquarePen /></ActionButton>
                      </div>
                    </div>
                    {recentNotes.length ? <div className="note-previews">{recentNotes.map(note =>
                      <Button key={note.id} variant="ghost" className="recent-note" aria-label={`Open note: ${note.title}`} onClick={() => openNote(note.id)}>
                        <NotePreview note={note} />
                      </Button>)}</div> : <Button variant="ghost" className="quiet-empty" onClick={newNote}>
                        <FileText /><span><strong>Write your first note</strong><span>Start typing or use Quick capture from any app.</span></span>
                      </Button>}
                  </section>}
                </>
              )
            )}
          </main>
          {editor}
          </div>
        </>
      )}
      {feedback && (
        <div key={feedback.token}
          className={`undo-toast ${feedback.action === "complete" ? "completion-toast" : ""}`} role="status">
          {feedback.action === "complete" && <Check className="completion-check" size="1.125rem" aria-hidden="true" />}
          <span className="completion-message"><strong>{feedback.count === 1 ? (feedback.action === "complete" ? "Task completed" : "Item deleted") : `${feedback.count} items ${feedback.action === "complete" ? "completed" : "deleted"}`}</strong>{feedback.title && <span dir="auto">{feedback.title}</span>}</span>
          <Button variant="ghost"
            disabled={undoing}
            onClick={() => void undoFeedback()}
          >
            Undo
          </Button>
          <ActionButton
            aria-label="Dismiss undo"
            onClick={() => setFeedback(null)}
          >
            <X size="0.875rem" />
          </ActionButton>
        </div>
      )}
      {edited && !feedback && (
        <div className="undo-toast completion-toast" role="status">
          <span className="completion-message"><strong>{edited.message}</strong><span dir="auto">{edited.title}</span></span>
          <Button variant="ghost" disabled={undoing} onClick={() => void revertEdit()}>Undo</Button>
          <ActionButton aria-label="Dismiss undo" onClick={() => setEdited(null)}><X size="0.875rem" /></ActionButton>
        </div>
      )}
      {projectEditor !== undefined && <ProjectEditor project={projectEditor} snapshot={snapshot} dispatch={dispatch} onClose={() => setProjectEditor(undefined)} onSaved={openProject} />}
      {templatesOpen && <Templates snapshot={snapshot} dispatch={dispatch} projectId={view === 'project' ? projectId : null} onClose={() => setTemplatesOpen(false)} />}
      {commandsOpen && <CommandMenu snapshot={snapshot} onClose={() => setCommandsOpen(false)} onTask={openEditor} onNote={openNote} onProject={openProject} actions={[
        { title: 'New note', run: newNote }, { title: 'New task', run: () => beginTask() }, { title: 'New project', run: () => setProjectEditor(null) },
        { title: 'Task templates', run: () => setTemplatesOpen(true) },
        { title: 'Quick capture', run: () => act({ type: 'window', action: 'capture' }) },
        ...views.map(item => ({ title: `Go to ${item.title}`, run: () => navigate(item.id) })),
        { title: 'Preferences', run: () => navigate('settings') }, { title: 'Recently deleted', run: () => navigate('trash') },
      ]} />}
      {accountPage && <SyncSettings initialPage={accountPage} sync={snapshot.sync} features={snapshot.syncFeatures} dispatch={dispatch}
        onClose={() => setAccountPage(null)} onReviewConflicts={() => { setAccountPage(null); setConflictsOpen(true); }} />}
      {conflictsOpen && <SyncConflicts snapshot={snapshot} dispatch={dispatch}
        onClose={() => { setConflictsOpen(false); clearError(); }}
        beforeResolve={async () => {
          if (editorDirty.current) throw new Error("Save or close your task changes before resolving a conflict.");
          await window.rivnote.prepareUpdate(true);
        }}
        onOpenItem={item => {
          setConflictsOpen(false);
          if (item.kind === "task") openEditor(item);
          else { openNote(item.id); }
        }} />}
      {role !== "main" && editor}
    </div>
  );
}
