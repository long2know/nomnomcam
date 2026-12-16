import { createContext, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { usePalette } from "./appearance";
import type { ChatWindowProps } from "./chat-window";
import "./chat-window.css";

type Size = { width: number; height: number };
type Box = Size & { x: number; y: number };
type Adjustment = "Move" | "Resize";
const edge = 12;
const limit = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)));
function fit(box: Box, view: Size): Box {
  const width = limit(box.width, 500, view.width - 2 * edge);
  const height = limit(box.height, 500, view.height - 2 * edge);
  return { width, height, x: limit(box.x, edge, view.width - width - edge), y: limit(box.y, edge, view.height - height - edge) };
}
function initial(view: Size) {
  return fit({ x: view.width * 0.35, y: view.height * 0.07, width: view.width * 0.59, height: view.height * 0.84 }, view);
}

const Controls = createContext<{
  box: Box | null; hint: string; toggle: () => void; reset: () => void;
  adjust: (kind: Adjustment, dx: number, dy: number, from?: Box) => void;
}>(null!);

export function ChatWindow({ active, launch, children }: ChatWindowProps) {
  const color = usePalette();
  const hint = useId();
  const [view, setView] = useState({ width: 0, height: 0 });
  const [box, setBox] = useState<Box | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const raised = useRef(launch);
  const revealAfterDock = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    const visual = window.visualViewport;
    const measure = () => {
      const size = {
        // Pinch zoom and the soft keyboard get the inline editor rather than an off-screen window.
        width: visual && visual.scale !== 1 ? 0 : Math.min(document.documentElement.clientWidth, visual?.width ?? Infinity),
        height: Math.min(document.documentElement.clientHeight, visual?.height ?? Infinity),
      };
      setView(size);
      const raise = raised.current !== launch;
      raised.current = launch;
      setBox(b => size.width < 900 || size.height < 600 ? null : b ? fit(b, size) : raise ? initial(size) : null);
    };
    measure();
    window.addEventListener("resize", measure);
    visual?.addEventListener("resize", measure);
    return () => { window.removeEventListener("resize", measure); visual?.removeEventListener("resize", measure); };
  }, [active, launch]);
  const eligible = active && view.width >= 900 && view.height >= 600;
  const floating = eligible && box !== null;
  useLayoutEffect(() => {
    if (!floating) {
      // Docking puts the conversation back in the page flow, moving the focused field.
      const target = revealAfterDock.current;
      revealAfterDock.current = null;
      if (target && target === document.activeElement) target.scrollIntoView({ block: "center", inline: "nearest" });
      return;
    }
    const panel = surface.current;
    const notebook = panel?.closest<HTMLElement>("#notebook-viewport");
    if (!panel || !notebook) return;
    let frame = 0;
    const reveal = ({ target }: FocusEvent) => {
      cancelAnimationFrame(frame);
      // A pointer press on an exposed part of a text field also matches :focus-visible.
      if (!(target instanceof HTMLElement) || target.matches(":active") || panel.contains(target) || target.contains(panel) ||
          target.closest('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) return;
      // Measure after the browser's own Tab scroll, not while the user moves or resizes chat.
      frame = requestAnimationFrame(() => {
        if (target !== document.activeElement || !target.matches(":focus-visible")) return;
        const field = target.getBoundingClientRect(), overlay = panel.getBoundingClientRect();
        if (field.left >= overlay.right || field.right <= overlay.left || field.top >= overlay.bottom || field.bottom <= overlay.top) return;
        revealAfterDock.current = target;
        setBox(null);
      });
    };
    notebook.addEventListener("focusin", reveal);
    return () => { notebook.removeEventListener("focusin", reveal); cancelAnimationFrame(frame); };
  }, [floating]);
  // Pointer moves update only the frame and handles, not the live transcript/editor.
  const content = useMemo(() => children(floating, eligible ? <WindowButtons /> : null), [children, eligible, floating]);
  const reset = () => setBox(initial(view));
  const toggle = () => {
    if (!box) { reset(); return; }
    const focused = document.activeElement;
    setBox(null);
    requestAnimationFrame(() => {
      const target = focused instanceof HTMLElement && surface.current?.contains(focused) ? focused :
        surface.current?.querySelector<HTMLElement>("[data-dock]");
      target?.scrollIntoView({ block: "nearest" });
    });
  };
  const adjust = (kind: Adjustment, dx: number, dy: number, from?: Box) => setBox((current) => {
    if (!current) return null;
    const b = from ?? current;
    return kind === "Move" ? fit({ ...b, x: b.x + dx, y: b.y + dy }, view) :
      fit({ ...b, width: Math.min(view.width - b.x - edge, b.width + dx), height: Math.min(view.height - b.y - edge, b.height + dy) }, view);
  });
  const style = {
    "--win-ink": color.brandForeground, "--win-stroke": color.fieldStroke, "--win-focus": color.focusStroke,
    "--win-bg": color.neutralBackground1, "--win-hover": color.brandBackground2, "--win-note": color.neutralForeground2,
    ...(!active && { display: "contents" }),
    ...(floating && { left: box.x, top: box.y, width: box.width, height: box.height }),
  } as CSSProperties;
  return <Controls.Provider value={{ box: floating ? box : null, hint, reset, toggle, adjust }}>
    <div ref={surface} role={floating ? "region" : undefined} aria-label={floating ? "Floating meal chat" : undefined}
      className={floating ? "meal-window floating" : "meal-window"} style={style}>
      {content}
      {floating && <div className="meal-window-foot">
        <span id={hint}>Drag a handle, use arrow keys, or click for step controls.</span>
        <Handle kind="Resize" />
      </div>}
    </div>
  </Controls.Provider>;
}

function WindowButtons() {
  const { box, toggle, reset } = useContext(Controls);
  return <div className="meal-window-buttons">
    {box && <><Handle kind="Move" /><button type="button" onClick={reset} title="Restore the initial size and position">Reset</button></>}
    <button type="button" data-dock="" onClick={toggle} title={box ? "Return chat to the notebook" : "Move and resize this chat in the notebook"}>
      {box ? "Dock chat" : "Float chat"}
    </button>
  </div>;
}

const steps = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as const;
function Handle({ kind }: { kind: Adjustment }) {
  const { box, hint, adjust } = useContext(Controls);
  const gesture = useRef<{ id: number; x: number; y: number; box: Box } | null>(null);
  const dragged = useRef(false);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const labels = kind === "Move" ? ["Left", "Right", "Up", "Down"] : ["Narrower", "Wider", "Shorter", "Taller"];
  return <div className="meal-window-handle" onBlur={(e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }} onKeyDown={(e) => {
    if (e.key === "Escape" && open) { e.preventDefault(); setOpen(false); trigger.current?.focus(); }
  }}>
    <button type="button" ref={trigger} className={kind === "Move" ? "move" : "resize"} aria-label={`${kind} chat window`}
      aria-controls={open ? id : undefined} aria-expanded={open} aria-describedby={hint} title={`${kind}: drag, use arrow keys, or click for steps`}
      onPointerDown={(e) => {
        if (!box || !e.isPrimary || e.button !== 0) return;
        if (document.activeElement instanceof HTMLTextAreaElement && e.currentTarget.closest(".meal-window")?.contains(document.activeElement))
          e.preventDefault();
        dragged.current = false;
        gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, box };
        e.currentTarget.setPointerCapture(e.pointerId);
      }} onPointerMove={(e) => {
        const start = gesture.current;
        if (!start || start.id !== e.pointerId) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (!dragged.current && Math.abs(dx) + Math.abs(dy) < 3) return;
        dragged.current = true;
        setOpen(false);
        adjust(kind, dx, dy, start.box);
      }} onLostPointerCapture={() => { gesture.current = null; }} onPointerCancel={() => { gesture.current = null; }}
      onClick={(e) => { if (!e.detail || !dragged.current) setOpen(!open); }}
      onKeyDown={(e) => {
        const direction = steps[e.key as keyof typeof steps];
        if (!direction) return;
        e.preventDefault();
        const step = e.shiftKey ? 96 : 24;
        adjust(kind, direction[0] * step, direction[1] * step);
      }}>{kind}</button>
    {open && <div id={id} role="group" aria-label={`${kind} chat in steps`} className="meal-window-steps">
      {Object.values(steps).map(([dx, dy], i) => <button key={i} type="button" onClick={() => adjust(kind, dx * 24, dy * 24)}>{labels[i]}</button>)}
    </div>}
  </div>;
}
