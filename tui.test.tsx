/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { createStore } from "solid-js/store";
import type { Plugin } from "@opencode/plugin/tui";
import { CostsSidebar, formatCost, groupByAgent, shareBar } from "./tui";

// =============================================================================
// Fake host data
// =============================================================================
interface FakeMessage {
  type: string;
  agent?: string;
  cost?: number;
  tokens?: { input?: number; output?: number };
}

interface FakeSession {
  id: string;
  parentID?: string;
}

/** Builds an assistant message for the fake store. */
function msg(agent: string, cost: number, output = 100): FakeMessage {
  return { type: "assistant", agent, cost, tokens: { input: 0, output } };
}

/**
 * Creates a reactive stand-in for the plugin context: sessions and messages
 * live in Solid stores, so mutating them re-renders the sidebar like the host.
 */
function createFakeHost(options: {
  messages?: Record<string, FakeMessage[]>;
  sessions?: FakeSession[];
  sync?: () => Promise<void>;
  view?: { open: boolean };
} = {}) {
  const [sessions, setSessions] = createStore<Record<string, FakeSession>>(
    Object.fromEntries((options.sessions ?? [{ id: "root" }]).map((s) => [s.id, s])),
  );
  const [messages, setMessages] = createStore<Record<string, FakeMessage[]>>(
    options.messages ?? {},
  );
  const [view, setView] = createStore(options.view ?? { open: true });

  const root = (sid: string): string => {
    let current = sid;
    while (sessions[current]?.parentID) current = sessions[current]!.parentID!;
    return current;
  };

  const ctx = {
    theme: {
      text: {
        base: "#ffffff",
        muted: "#aaaaaa",
        faint: "#555555",
        feedback: { error: { base: "#ff0000" } },
      },
    },
    storage: {
      store: () =>
        [
          view,
          async (mutation: (draft: { open: boolean }) => void) =>
            setView((draft) => {
              const next = { ...draft };
              mutation(next);
              return next;
            }),
        ] as const,
    },
    data: {
      session: {
        root,
        family: (rootID: string) => Object.keys(sessions).filter((id) => root(id) === rootID),
        get: (sid: string) => sessions[sid],
        message: {
          list: (sid: string) => messages[sid] ?? [],
          sync: options.sync ?? (async () => {}),
        },
      },
    },
  } as unknown as Plugin.Context;

  return {
    ctx,
    addMessage: (sid: string, m: FakeMessage) =>
      setMessages(sid, (list) => [...(list ?? []), m]),
    addSession: (s: FakeSession, list: FakeMessage[]) => {
      setMessages(s.id, list);
      setSessions(s.id, s);
    },
  };
}

let current: Awaited<ReturnType<typeof testRender>> | undefined;

/** Renders the sidebar block at sidebar width and returns the test setup. */
async function renderSidebar(ctx: Plugin.Context, width = 36) {
  current = await testRender(() => <CostsSidebar ctx={ctx} sessionID="root" />, {
    width,
    height: 20,
  });
  await current.renderOnce();
  return current;
}

/** Returns the non-empty lines of the current frame, right-trimmed. */
function lines(frame: string): string[] {
  return frame
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
}

afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

// =============================================================================
// Pure helpers
// =============================================================================
describe("formatCost", () => {
  test("uses 4 decimals below $1 and 2 decimals from $1", () => {
    expect(formatCost(0)).toBe("$0.0000");
    expect(formatCost(0.001874)).toBe("$0.0019");
    expect(formatCost(1.234)).toBe("$1.23");
  });
});

describe("shareBar", () => {
  test("fills proportionally to the share", () => {
    expect(shareBar(0)).toEqual({ filled: "", empty: "░".repeat(10) });
    expect(shareBar(1)).toEqual({ filled: "█".repeat(10), empty: "" });
    expect(shareBar(0.79).filled).toBe("█".repeat(8));
    expect(shareBar(0.21).filled).toBe("█".repeat(2));
  });

  test("clamps out-of-range shares and always keeps 10 cells", () => {
    expect(shareBar(-0.5).filled).toBe("");
    expect(shareBar(1.5).filled).toBe("█".repeat(10));
    for (const s of [0, 0.04, 0.05, 0.33, 0.5, 0.96, 1]) {
      const bar = shareBar(s);
      expect(bar.filled.length + bar.empty.length).toBe(10);
    }
  });
});

describe("groupByAgent", () => {
  test("sums per agent, sorts by cost and skips non-assistant messages", () => {
    const result = groupByAgent([
      msg("explore", 0.0005, 50),
      msg("build", 0.001, 100),
      msg("build", 0.0009, 100),
      { type: "user", agent: "build", cost: 5 },
      { type: "assistant", cost: 0.0001 },
    ]);
    expect(result.agents.map((g) => [g.agent, g.messageCount])).toEqual([
      ["build", 2],
      ["explore", 1],
      ["other", 1],
    ]);
    expect(result.totalCost).toBeCloseTo(0.0025, 10);
    expect(result.totalTok).toBe(250);
  });
});

// =============================================================================
// Rendering
// =============================================================================
describe("CostsSidebar", () => {
  test("renders total, share bars and right-aligned costs", async () => {
    const host = createFakeHost({
      messages: { root: [msg("build", 0.0019, 11_700), msg("explore", 0.0005, 2_500)] },
    });
    const { captureCharFrame } = await renderSidebar(host.ctx);
    const out = lines(captureCharFrame());

    expect(out[0]).toBe("Costs");
    expect(out[1]).toBe("$0.0024 · 14.2K tok");
    expect(out[2]).toMatch(/^build\s+████████░░ \$0\.0019$/);
    expect(out[3]).toMatch(/^explore\s+██░░░░░░░░ \$0\.0005$/);
    // Bars and costs start in the same column on every row.
    expect(out[2]!.indexOf("█")).toBe(out[3]!.indexOf("█"));
    expect(out[2]!.indexOf("$")).toBe(out[3]!.indexOf("$"));
  });

  test("updates bars and total when a new message arrives", async () => {
    const host = createFakeHost({
      messages: { root: [msg("build", 0.0019), msg("explore", 0.0005)] },
    });
    const { captureCharFrame, renderOnce } = await renderSidebar(host.ctx);
    expect(captureCharFrame()).toContain("████████░░ $0.0019");

    host.addMessage("root", msg("explore", 0.0024));
    await renderOnce();
    const out = lines(captureCharFrame());

    expect(out[1]).toStartWith("$0.0048");
    // explore now leads: 0.0029 of 0.0048 ≈ 60%.
    expect(out[2]).toMatch(/^explore\s+██████░░░░ \$0\.0029$/);
    expect(out[3]).toMatch(/^build\s+████░░░░░░ \$0\.0019$/);
  });

  test("includes agents from a child session that appears later", async () => {
    const host = createFakeHost({ messages: { root: [msg("build", 0.001)] } });
    const { captureCharFrame, renderOnce } = await renderSidebar(host.ctx);
    expect(captureCharFrame()).not.toContain("explore");

    host.addSession({ id: "child", parentID: "root" }, [msg("explore", 0.001)]);
    await renderOnce();
    const frame = captureCharFrame();

    expect(frame).toContain("$0.0020");
    expect(frame).toMatch(/explore\s+█████░░░░░ \$0\.0010/);
  });

  test("shows empty bars and no NaN when everything is free", async () => {
    const host = createFakeHost({ messages: { root: [msg("build", 0), msg("plan", 0)] } });
    const { captureCharFrame } = await renderSidebar(host.ctx);
    const frame = captureCharFrame();

    expect(frame).not.toContain("NaN");
    expect(frame).not.toContain("█");
    expect(frame).toContain("░".repeat(10) + " $0.0000");
  });

  test("shows No data for a session without assistant messages", async () => {
    const host = createFakeHost();
    const { captureCharFrame } = await renderSidebar(host.ctx);
    expect(lines(captureCharFrame())).toEqual(["Costs", "No data"]);
  });

  test("truncates long agent names instead of overflowing the sidebar", async () => {
    const host = createFakeHost({
      messages: { root: [msg("an-extremely-long-agent-name", 0.001), msg("build", 0.001)] },
    });
    const { captureCharFrame } = await renderSidebar(host.ctx, 30);
    const row = lines(captureCharFrame()).find((l) => l.startsWith("an-"))!;

    // OpenTUI truncates in the middle, like the built-in MCP block.
    expect(row).toMatch(/^an-.*\.\.\..*name\s/);
    expect(row).toEndWith("$0.0010");
    expect(row.length).toBeLessThanOrEqual(30);
  });

  test("shows Loading… until messages are synced", async () => {
    const host = createFakeHost({ sync: () => new Promise(() => {}) });
    const { captureCharFrame } = await renderSidebar(host.ctx);
    expect(lines(captureCharFrame())).toEqual(["Costs", "Loading…"]);
  });

  test("shows the error when syncing fails", async () => {
    const host = createFakeHost({ sync: async () => Promise.reject(new Error("boom")) });
    const { waitForFrame } = await renderSidebar(host.ctx);
    const frame = await waitForFrame((f) => f.includes("boom"));
    expect(lines(frame)).toEqual(["Costs", "boom"]);
  });

  test("is not collapsible with 4 agents", async () => {
    const host = createFakeHost({
      messages: { root: ["a", "b", "c", "d"].map((a) => msg(a, 0.001)) },
    });
    const { captureCharFrame, mockMouse, renderOnce } = await renderSidebar(host.ctx);
    expect(lines(captureCharFrame())[0]).toBe("Costs");

    await mockMouse.click(1, 0);
    await renderOnce();
    expect(lines(captureCharFrame())).toHaveLength(6);
  });

  test("collapses and expands 5+ agents by clicking the header", async () => {
    const host = createFakeHost({
      messages: { root: ["a", "b", "c", "d", "e"].map((a) => msg(a, 0.001)) },
    });
    const { captureCharFrame, mockMouse, renderOnce } = await renderSidebar(host.ctx);
    expect(lines(captureCharFrame())[0]).toBe("▼ Costs");
    expect(lines(captureCharFrame())).toHaveLength(7);

    await mockMouse.click(1, 0);
    await renderOnce();
    expect(lines(captureCharFrame())).toEqual(["▶ Costs", "$0.0050 · 500 tok"]);

    await mockMouse.click(1, 0);
    await renderOnce();
    expect(lines(captureCharFrame())).toHaveLength(7);
  });

  test("starts collapsed when the stored view is closed", async () => {
    const host = createFakeHost({
      messages: { root: ["a", "b", "c", "d", "e"].map((a) => msg(a, 0.001)) },
      view: { open: false },
    });
    const { captureCharFrame } = await renderSidebar(host.ctx);
    expect(lines(captureCharFrame())).toEqual(["▶ Costs", "$0.0050 · 500 tok"]);
  });
});
