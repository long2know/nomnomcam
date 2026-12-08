import { useLayoutEffect, useRef, type ReactNode } from "react";
import { usePalette } from "./appearance";
import type { FoodResearchLinkV1, GroundedFoodV1 } from "./generated/types.gen";

const pinnedWidget = "293ddb194480dae46bd4c32f716935a830d94caaf49c94a6079a71b9551c3da9";
const providerRedirect = /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[a-zA-Z0-9_-]{1,4000}={0,2}$/;
const safeLink = { target: "_blank", rel: "noopener noreferrer", referrerPolicy: "no-referrer" } as const;
const invalid = () => new Error("Unsupported grounded display");

function validLinks(links: FoodResearchLinkV1[], max: number) {
  return Array.isArray(links) && links.length >= 1 && links.length <= max && links.every(link =>
    typeof link?.title === "string" && link.title.trim().length > 0 && link.title.length <= 300 &&
    typeof link.href === "string" && link.href === link.href.trim() && providerRedirect.test(link.href));
}

// Verify the entire presentation before displaying ANY of Google's response. Only the pinned, empty
// style/branding skeleton reaches an HTML parser. Neither model text nor link strings are HTML.
export async function prepareGroundedFood(data: GroundedFoodV1) {
  if (typeof data?.text !== "string" || !data.text.trim() || data.text.length > 12000 || !validLinks(data.sources, 32) ||
      !Array.isArray(data.citations) || !data.citations.length || data.citations.length > 64 ||
      !data.suggestions || typeof data.suggestions.template !== "string" || data.suggestions.template.length > 32000 ||
      !validLinks(data.suggestions.links, 16)) throw invalid();
  const { text, sources } = data;
  const ends = new Map<number, Set<number>>();
  const boundary = (n: number) => Number.isInteger(n) && n >= 0 && n <= text.length &&
    !(n > 0 && n < text.length && /[\uD800-\uDBFF]/.test(text[n - 1]) && /[\uDC00-\uDFFF]/.test(text[n]));
  for (const { start, end, text: quote, sources: refs } of data.citations) {
    if (!boundary(start) || !boundary(end) || end <= start || quote !== text.slice(start, end) || !Array.isArray(refs) ||
        !refs.length || refs.length > 32 || refs.some(i => !Number.isInteger(i) || i < 0 || i >= sources.length)) throw invalid();
    const here = ends.get(end) ?? new Set<number>();
    for (const i of refs) here.add(i);
    ends.set(end, here);
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data.suggestions.template)));
  if (Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") !== pinnedWidget ||
      typeof HTMLDialogElement === "undefined" || !HTMLDialogElement.prototype.showModal) throw invalid();
  const template = document.createElement("template");
  template.innerHTML = data.suggestions.template;
  const carousel = template.content.querySelector(".carousel")!;
  for (const { title, href } of data.suggestions.links) {
    const link = document.createElement("a");
    Object.assign(link, { ...safeLink, className: "chip", href, textContent: title });
    carousel.append("\n    ", link);
  }
  carousel.append("\n  ");
  const widget = document.createElement("div");
  const shadow = widget.attachShadow({ mode: "open" });
  shadow.append(template.content);
  // A deployment CSP can reject inline styles. Don't show a result with an unstyled/hidden attribution widget.
  const probe = document.createElement("div");
  probe.hidden = true;
  probe.append(widget);
  document.body.append(probe);
  try {
    const chip = getComputedStyle(shadow.querySelector(".chip")!);
    if (chip.display !== "inline-block" || chip.borderRadius !== "16px" ||
        getComputedStyle(shadow.querySelector(".container")!).display !== "flex") throw invalid();
  } finally { probe.remove(); widget.remove(); }
  return { text, sources, ends, widget };
}

export type PreparedFood = Awaited<ReturnType<typeof prepareGroundedFood>>;

export function GroundedFoodDialog({ result, onClose }: { result: PreparedFood; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const mount = useRef<HTMLDivElement>(null);
  const colors = usePalette();
  useLayoutEffect(() => {
    const shell = dialog.current!;
    mount.current!.replaceChildren(result.widget);
    shell.showModal();
    return () => { result.widget.remove(); };
  }, [result]);
  const pieces: ReactNode[] = [];
  let offset = 0;
  for (const end of [...result.ends.keys()].sort((a, b) => a - b)) {
    pieces.push(result.text.slice(offset, end));
    for (const i of result.ends.get(end)!) {
      pieces.push(<sup key={`${end}-${i}`}><a {...safeLink} aria-label={`Source ${i + 1}: ${result.sources[i].title}`}
        href={result.sources[i].href}>[{i + 1}]</a></sup>);
    }
    offset = end;
  }
  pieces.push(result.text.slice(offset));
  return <dialog ref={dialog} onClose={onClose} aria-label="Gemini research with Google Search"
    style={{ boxSizing: "border-box", maxWidth: "min(46rem, 96vw)", width: "100%", maxHeight: "92vh", overflow: "auto",
      background: colors.neutralBackground1, color: colors.neutralForeground1, border: `1px solid ${colors.fieldStroke}`,
      borderRadius: 12, padding: 18, fontFamily: "system-ui, sans-serif" }}>
    <h2>Gemini research with Google Search</h2>
    <button type="button" onClick={() => dialog.current?.close()}>Close research result</button>
    <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "1em 0" }}>{pieces}</div>
    <div ref={mount} aria-label="Google Search suggestions" role="group" />
    <h3>Sources</h3>
    <ol>{result.sources.map(({ title, href }, i) => <li key={i}><a {...safeLink} href={href}>{title}</a></li>)}</ol>
  </dialog>;
}
