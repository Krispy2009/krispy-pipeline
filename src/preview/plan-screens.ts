import { fencedLines } from "../markers.js";
import { screenSchema, type PreviewConfig } from "./schema.js";

/**
 * The extra screens a plan names (#98), from its `### 📸 Extra screens` section. Pure: no I/O. The text is untrusted: the
 * caller passes only an approved plan's body (`approvedPlanBody()`), and every entry is held to the same rules as
 * `preview.web.screens`. Rejected text is never returned, only the fact that there was some.
 */

/** How many screens a plan can add to the configured ones. */
export const MAX_PLAN_SCREENS = 5;

export const PLAN_SCREENS_HEADING = "### 📸 Extra screens";

export interface PlanScreens {
  /** Valid screens that aren't configured already, at most `MAX_PLAN_SCREENS`, in the plan's order. */
  screens: PreviewConfig["web"]["screens"];
  /** The section held a line that isn't a valid entry. */
  malformed: boolean;
  /** The section named more new screens than the limit. */
  overLimit: boolean;
}

const ENTRY = /^- ([^:]*): `([^`]*)`$/;
/** The section ends at the next heading or HTML comment (the plan marker). */
const SECTION_END = /^(?:#{1,6}\s|<!--)/;

/** Two spellings of one screen: `/settings` and `/settings/`. */
const samePath = (path: string): string => path.replace(/\/+$/, "");

export function planScreens(body: string, configured: PreviewConfig["web"]["screens"]): PlanScreens {
  const result: PlanScreens = { screens: [], malformed: false, overLimit: false };
  const seen = new Set(configured.map((screen) => samePath(screen.path)));
  let inSection = false;
  for (const { text, fenced } of fencedLines(body)) {
    const line = text.trimEnd();
    if (!inSection) {
      inSection = !fenced && line === PLAN_SCREENS_HEADING;
      continue;
    }
    if (!fenced && SECTION_END.test(line)) break;
    if (line === "") continue;
    const match = fenced ? null : ENTRY.exec(line);
    const entry = match === null ? undefined : screenSchema.safeParse({ name: match[1], path: match[2] });
    if (entry?.success !== true) {
      result.malformed = true;
      continue;
    }
    const key = samePath(entry.data.path);
    if (seen.has(key)) continue;
    seen.add(key);
    if (result.screens.length === MAX_PLAN_SCREENS) result.overLimit = true;
    else result.screens.push(entry.data);
  }
  return result;
}
