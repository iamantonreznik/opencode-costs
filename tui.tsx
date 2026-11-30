/** @jsxImportSource @opentui/solid */

// =============================================================================
// 1. Imports
// =============================================================================
import { Plugin } from "@opencode/plugin/tui";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";

// =============================================================================
// 2. Constants
// =============================================================================
const id = "opencode-costs";
const BAR_WIDTH = 10;
const COLLAPSE_AFTER = 4; // agent rows become collapsible above this count

// =============================================================================
// 3. Types
// =============================================================================
interface SessionInfo {
  id: string;
  parentID?: string;
}

// In OpenCode v2, cost and token usage live on each assistant message,
// which also carries the `agent` that produced it. We aggregate from there.
interface AssistantMessageInfo {
  type: "assistant" | string;
  agent?: string;
  cost?: number;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
}

interface AgentGroup {
  agent: string;
  cost: number;
  tokIn: number;
  tokOut: number;
  messageCount: number;
}

interface CostState {
  status: "loading" | "ready" | "error";
  totalCost: number;
  totalTok: number;
  agents: AgentGroup[];
  error?: string;
}

// =============================================================================
// 4. Formatting Utilities
// =============================================================================
/** Formats a USD cost: 2 decimals from $1, 4 decimals below. */
export function formatCost(c: number): string {
  return "$" + c.toFixed(c >= 1 ? 2 : 4);
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(Math.trunc(n));
}

/** Splits a cost share (0..1) into the filled and empty parts of a bar. */
export function shareBar(share: number): { filled: string; empty: string } {
  const n = Math.round(Math.min(1, Math.max(0, share)) * BAR_WIDTH);
  return { filled: "█".repeat(n), empty: "░".repeat(BAR_WIDTH - n) };
}

// =============================================================================
// 5. Session Tree — Index & Traversal
// =============================================================================
function buildSessionIndex(sessions: SessionInfo[]): Map<string, SessionInfo[]> {
  const index = new Map<string, SessionInfo[]>();
  for (const s of sessions) {
    const pid = s.parentID || "";
    let list = index.get(pid);
    if (!list) {
      list = [];
      index.set(pid, list);
    }
    list.push(s);
  }
  return index;
}

function gatherSubtree(
  rootId: string,
  index: Map<string, SessionInfo[]>,
): Set<string> {
  const subtree = new Set<string>();
  const queue = [rootId];
  while (queue.length) {
    const sid = queue.shift()!;
    if (subtree.has(sid)) continue;
    subtree.add(sid);
    const children = index.get(sid) || [];
    for (const child of children) {
      if (!subtree.has(child.id)) queue.push(child.id);
    }
  }
  return subtree;
}

// =============================================================================
// 6. Agent Aggregation
// =============================================================================
// Aggregates cost/tokens from assistant messages, grouped by the agent that
// produced each message. Because attribution is per-message (not per-session),
// this correctly splits costs even when Plan/Build share one session.
export function groupByAgent(
  messages: AssistantMessageInfo[],
): { agents: AgentGroup[]; totalCost: number; totalTok: number } {
  const byAgent = new Map<string, AgentGroup>();
  for (const m of messages) {
    if (m.type !== "assistant") continue;
    const agent = m.agent || "other";
    let group = byAgent.get(agent);
    if (!group) {
      group = { agent, cost: 0, tokIn: 0, tokOut: 0, messageCount: 0 };
      byAgent.set(agent, group);
    }
    group.cost += m.cost || 0;
    group.tokIn += m.tokens?.input || 0;
    group.tokOut += m.tokens?.output || 0;
    group.messageCount += 1;
  }
  const agents = [...byAgent.values()].sort((a, b) => b.cost - a.cost);
  return {
    agents,
    totalCost: agents.reduce((sum, g) => sum + g.cost, 0),
    totalTok: agents.reduce((sum, g) => sum + g.tokIn + g.tokOut, 0),
  };
}

// =============================================================================
// 7. Sidebar Component
// =============================================================================
/** Renders per-agent costs for the session and its child sessions. */
export function CostsSidebar(props: { ctx: Plugin.Context; sessionID: string }) {
  const sessions = props.ctx.data.session;
  const [status, setStatus] = createSignal<"loading" | "ready" | "error">("loading");
  const [error, setError] = createSignal<string>();

  // Session subtree from the host's live store (the session and its children).
  const subtree = createMemo(() => {
    const family = sessions.family(sessions.root(props.sessionID));
    const infos = family
      .map((sid) => sessions.get(sid))
      .filter((s): s is NonNullable<typeof s> => !!s);
    return [...gatherSubtree(props.sessionID, buildSessionIndex(infos))];
  });

  // Load messages for every session in the subtree; the store keeps them live.
  createEffect(() => {
    const ids = subtree();
    Promise.all(ids.map((sid) => sessions.message.sync(sid)))
      .then(() => setStatus("ready"))
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        setStatus("error");
      });
  });

  const state = createMemo<CostState>(() => {
    if (status() !== "ready") {
      return { status: status(), totalCost: 0, totalTok: 0, agents: [], error: error() };
    }
    const messages = subtree().flatMap(
      (sid) => sessions.message.list(sid) as AssistantMessageInfo[],
    );
    return { status: "ready", ...groupByAgent(messages) };
  });

  const theme = () => props.ctx.theme;

  // Collapsed/expanded state persists across restarts, like built-in blocks.
  const [view, setView] = props.ctx.storage.store("view", { initial: { open: true } });
  const collapsible = () => state().agents.length > COLLAPSE_AFTER;
  const toggle = () => {
    if (!collapsible()) return;
    setView((d) => {
      d.open = !d.open;
    }).catch(() => {});
  };

  // Costs are right-aligned to a shared width so the bars line up.
  const costWidth = () =>
    Math.max(0, ...state().agents.map((g) => formatCost(g.cost).length));

  return (
    <box gap={0}>
      <box flexDirection="row" gap={1} onMouseDown={toggle}>
        <Show when={collapsible()}>
          <text fg={theme().text.base}>{view.open ? "▼" : "▶"}</text>
        </Show>
        <text fg={theme().text.base}>
          <b>Costs</b>
        </text>
      </box>
      <Show when={state().status === "loading"}>
        <text fg={theme().text.muted}>Loading…</text>
      </Show>
      <Show when={state().status === "error"}>
        <text fg={theme().text.feedback.error.base}>{state().error || "Unknown error"}</text>
      </Show>
      <Show when={state().status === "ready"}>
        <text fg={theme().text.muted} wrapMode="none">
          {state().agents.length
            ? `${formatCost(state().totalCost)} · ${formatTokenCount(state().totalTok)} tok`
            : "No data"}
        </text>
        <Show when={!collapsible() || view.open}>
          <For each={state().agents}>
            {(g) => {
              const bar = () =>
                shareBar(state().totalCost > 0 ? g.cost / state().totalCost : 0);
              return (
                <box flexDirection="row" gap={1} minWidth={0}>
                  <text
                    fg={theme().text.muted}
                    wrapMode="none"
                    truncate
                    flexGrow={1}
                    flexShrink={1}
                    minWidth={0}
                  >
                    {g.agent}
                  </text>
                  <text wrapMode="none" flexShrink={0}>
                    <span style={{ fg: theme().text.base }}>{bar().filled}</span>
                    <span style={{ fg: theme().text.faint }}>{bar().empty}</span>
                  </text>
                  <text fg={theme().text.muted} wrapMode="none" flexShrink={0}>
                    {formatCost(g.cost).padStart(costWidth())}
                  </text>
                </box>
              );
            }}
          </For>
        </Show>
      </Show>
    </box>
  );
}

// =============================================================================
// 8. Plugin Entry Point & Module Export
// =============================================================================
export default Plugin.define({
  id,
  setup(ctx) {
    return ctx.ui.slot({
      append: "sidebar.content",
      render: (input) => <CostsSidebar ctx={ctx} sessionID={input.sessionID} />,
    });
  },
});
