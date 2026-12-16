// Moved to apps/_lib/modChat.js so other overlays can read mod commands too.
import { createChatListener as create } from "../_lib/modChat.js";

export const createChatListener = (options) => create({ name: "gta6-counters", ...options });
