import type { Engine } from "../../agents.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { copilot } from "./copilot.ts";
import { cursor } from "./cursor.ts";
import { gemini } from "./gemini.ts";
import { opencode } from "./opencode.ts";
import type { EngineDef } from "./types.ts";

/** Every engine the runner can start. Adding one: a module here, its name in agents.ts's ENGINES. */
export const ENGINE_DEFS: Record<Engine, EngineDef> = { claude, codex, copilot, cursor, gemini, opencode };

/** An engine by name; undefined for a name that is not one (a run from an older board, a typo). */
export const engineDef = (name: string): EngineDef | undefined => (Object.hasOwn(ENGINE_DEFS, name) ? ENGINE_DEFS[name as Engine] : undefined);
