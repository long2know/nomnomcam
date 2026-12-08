import { useRef, useState, type CSSProperties } from "react";
import { usePalette } from "./appearance";
import type { ChatCopyProps } from "./chat-copy";
import "./chat-copy.css";

// Fluent System Icons: document_copy_20_regular. See public/licenses/fluent-system-icons.txt.
const documentCopy = "M6 4c0-1.1.9-2 2-2h3.59q.62.01 1.06.44l3.91 3.91c.28.28.44.67.44 1.06V14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2zm2-1a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V8h-3.5A1.5 1.5 0 0 1 11 6.5V3zm4 .2v3.3c0 .28.22.5.5.5h3.3zM4 5a1 1 0 0 1 1-1v10a3 3 0 0 0 3 3h7a1 1 0 0 1-1 1H7.94A3.94 3.94 0 0 1 4 14.06z";

export function ChatCopy({ label, onPress }: ChatCopyProps) {
  const color = usePalette();
  const hit = useRef<DOMRect | null>(null);
  const cancelled = useRef(false);
  const [dismissed, setDismissed] = useState(false);
  return <span className="meal-copy" style={{
    color: color.brandForeground, "--copy-focus": color.focusStroke, "--copy-hover": color.brandBackground2,
    "--copy-tip": color.neutralForeground1, "--copy-tip-text": color.neutralBackground1,
  } as CSSProperties} onPointerEnter={() => setDismissed(false)} onFocus={() => setDismissed(false)}>
    <button type="button" aria-label={label} onKeyDown={(e) => { if (e.key === "Escape") setDismissed(true); }}
      onPointerDown={(e) => {
        cancelled.current = false;
        if (e.pointerType !== "mouse" || e.button !== 0 || !e.isPrimary || !(document.activeElement instanceof HTMLTextAreaElement) ||
            !e.currentTarget.closest(".meal-window")?.contains(document.activeElement)) return;
        // WebKit can pan its focused textarea back into view between down and up. Keep the
        // original hit target for a stationary click; dragging off or scrolling still cancels.
        e.preventDefault();
        hit.current = e.currentTarget.getBoundingClientRect();
        e.currentTarget.setPointerCapture(e.pointerId);
      }} onPointerUp={(e) => {
        const r = hit.current;
        if (r && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) cancelled.current = true;
      }} onWheel={() => { if (hit.current) cancelled.current = true; }}
      onLostPointerCapture={() => { hit.current = null; }} onPointerCancel={() => { cancelled.current = true; }}
      onClick={(e) => { if (!e.detail || !cancelled.current) onPress(); }}>
      <svg aria-hidden="true" focusable="false" pointerEvents="none" width="20" height="20" viewBox="0 0 20 20" fill="currentColor">
        <path d={documentCopy} />
      </svg>
    </button>
    {!dismissed && <span aria-hidden="true" className="meal-copy-tip">Copy message</span>}
  </span>;
}
